/**
 * Freefall + DeskDive-style safety gate for desktop actions.
 *
 * - Enforces explicit input modes: `dry-run` (default), `guide`, `background`, `drive`.
 * - Flags destructive keyboard chords, dangerous terminal text, and credential entry
 *   unless explicitly confirmed (`confirmDestructive: true`).
 * - Pure deterministic checks; never executes desktop side effects.
 */
import type { LiveCuaAction } from './types.ts'

export type LiveCuaMode = 'dry-run' | 'guide' | 'background' | 'drive'

export interface SafetyVerdict {
  allowed: boolean
  needsConfirmation: boolean
  dryRunOnly: boolean
  rule?: string
  reason?: string
}

const DESTRUCTIVE_KEY_PATTERNS: ReadonlyArray<{ rule: string; re: RegExp; reason: string }> = [
  { rule: 'SYSTEM_REBOOT_CHORD', re: /^(?:ctrl|control)\+alt\+(?:del|delete|backspace)$/i, reason: 'System reboot/logout key chord requires explicit confirmation.' },
  { rule: 'CLOSE_WINDOW_CHORD', re: /^(?:alt\+f4|(?:ctrl|control|cmd|meta|super)\+q)$/i, reason: 'Application quit/close shortcut requires explicit confirmation.' },
  { rule: 'LOCK_SESSION_CHORD', re: /^(?:super|meta|cmd)\+l$/i, reason: 'Desktop session lock shortcut requires explicit confirmation.' },
  { rule: 'PERMANENT_DELETE_CHORD', re: /^shift\+(?:del|delete)$/i, reason: 'Permanent delete shortcut requires explicit confirmation.' },
]

const DANGEROUS_TEXT_PATTERNS: ReadonlyArray<{ rule: string; re: RegExp; reason: string }> = [
  { rule: 'DANGEROUS_SHELL_RM', re: /\brm\s+-[a-z]*r[a-z]*f\b|\brm\s+-rf\b/i, reason: 'Recursive forced deletion command requires explicit confirmation.' },
  { rule: 'PRIVILEGE_ESCALATION', re: /\bsudo\s+/i, reason: 'Privileged sudo command requires explicit confirmation.' },
  { rule: 'DISK_DESTRUCTIVE_CMD', re: /\b(?:mkfs|dd\s+if=|wipefs|fdisk|parted)\b/i, reason: 'Disk-modifying command requires explicit confirmation.' },
  { rule: 'CREDENTIAL_LIKE_SECRET', re: /\b(?:sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16})\b/, reason: 'Credential-like secret token must not be typed automatically.' },
]

/** Inspect a single desktop action against the active mode and destructive-action gate. */
export function evaluateActionSafety(
  action: LiveCuaAction,
  mode: LiveCuaMode,
  options: { confirmDestructive?: boolean } = {},
): SafetyVerdict {
  if (action.kind === 'sleep') {
    return { allowed: true, needsConfirmation: false, dryRunOnly: mode === 'dry-run' || mode === 'guide' }
  }

  if (action.kind === 'press_key') {
    const normalized = action.key.trim().replace(/\s+/g, '')
    for (const check of DESTRUCTIVE_KEY_PATTERNS) {
      if (check.re.test(normalized)) {
        if (options.confirmDestructive && (mode === 'drive' || mode === 'background')) {
          return { allowed: true, needsConfirmation: false, dryRunOnly: false, rule: check.rule }
        }
        return { allowed: false, needsConfirmation: true, dryRunOnly: mode === 'dry-run' || mode === 'guide', rule: check.rule, reason: check.reason }
      }
    }
  }

  if (action.kind === 'type_text') {
    for (const check of DANGEROUS_TEXT_PATTERNS) {
      if (check.re.test(action.text)) {
        if (check.rule === 'CREDENTIAL_LIKE_SECRET') {
          // Never auto-type secrets even with confirmDestructive.
          return { allowed: false, needsConfirmation: false, dryRunOnly: true, rule: check.rule, reason: check.reason }
        }
        if (options.confirmDestructive && (mode === 'drive' || mode === 'background')) {
          return { allowed: true, needsConfirmation: false, dryRunOnly: false, rule: check.rule }
        }
        return { allowed: false, needsConfirmation: true, dryRunOnly: mode === 'dry-run' || mode === 'guide', rule: check.rule, reason: check.reason }
      }
    }
  }

  if (mode === 'dry-run' || mode === 'guide') {
    return {
      allowed: true,
      needsConfirmation: false,
      dryRunOnly: true,
      reason: `Mode is '${mode}': action validated and previewed without injecting OS input.`,
    }
  }

  return { allowed: true, needsConfirmation: false, dryRunOnly: false }
}

/** Inspect an entire burst before dispatch (fail-closed on the first unsafe action). */
export function evaluateBurstSafety(
  actions: readonly LiveCuaAction[],
  mode: LiveCuaMode,
  options: { confirmDestructive?: boolean } = {},
): { ok: boolean; dryRunOnly: boolean; blockedIndex?: number; verdict?: SafetyVerdict } {
  let dryRunOnly = mode === 'dry-run' || mode === 'guide'
  for (let i = 0; i < actions.length; i++) {
    const verdict = evaluateActionSafety(actions[i]!, mode, options)
    if (verdict.dryRunOnly) dryRunOnly = true
    if (!verdict.allowed) {
      return { ok: false, dryRunOnly: true, blockedIndex: i, verdict }
    }
  }
  return { ok: true, dryRunOnly }
}
