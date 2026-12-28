import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-file-upload/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '../../packages/lyapunov-contracts/src/workbench-slots.ts'
import { createNativeNavigation } from '../../packages/lyapunov-shell/src/native-navigation.ts'
import { registerWorkspaceClient } from '../../packages/lyapunov-workspace/src/client.tsx'
import { clearReconstructionRequests, ReconstructionDrop, requestReconstruction } from '../../packages/lyapunov-shell/src/reconstruction-entry.tsx'
import { Workbench } from '../../packages/lyapunov-shell/src/workbench.tsx'
import { applyEngineSettings } from '../../packages/lyapunov-shell/src/engine-settings.tsx'
import { applyRobotLibrarySettings } from '../../packages/lyapunov-shell/src/robot-library-settings.tsx'
import { applyDomainCommandCards } from '../../packages/lyapunov-shell/src/domain-command-card.tsx'

const kind = 'lyapunov.scene'
const namespace = 'lyapunov'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    lyapunov: 'open' | 'description'
  }
}

export const inject = ['locale', 'slots', 'sidebarRightTabs', 'sidebarRight', 'fileUpload', 'layout', 'sessions', 'uiWorkspace']

export function apply(ctx: Context) {
  ctx.effect(() => ctx.locale.register(namespace, {
    zh: { open: '场景工作台', description: '编辑三维场景，运行多引擎物理仿真，控制机械臂与机器人并查看录制结果。' },
    en: { open: 'Scene workbench', description: 'Edit 3D scenes, run multi-engine physics, control robots, and inspect or record results.' },
  }))
  const { openResource, openHistorySession } = createNativeNavigation(ctx)
  registerWorkspaceClient(ctx)
  const translate = ctx.locale.bind(namespace)
  const tr = (zh: string, en: string) => translate('open') === 'Scene workbench' ? en : zh
  applyEngineSettings(ctx, tr)
  applyRobotLibrarySettings(ctx, tr, kind)
  applyDomainCommandCards(ctx)
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: kind, kind, keepMounted: true, title: () => translate('open'),
    guide: [{ id: kind, order: 10, title: () => translate('open'), description: () => translate('description') }],
  }))
  // 独立插件的场景标签按需挂载，聊天素材只交给原会话的可见工作台。
  ctx.effect(() => clearReconstructionRequests)
  function ComposerEntry({ sessionId }: PropsRuntime<'conversation.input.overlay'>) {
    return <ReconstructionDrop key={sessionId} sessionId={sessionId} tr={tr}
      open={files => requestReconstruction(sessionId, files, () => ctx.sidebarRight.openTabIn(sessionId as SessionId, kind))}
    />
  }
  ctx.effect(() => ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
    name: 'conversation.input.overlay', id: 'lyapunov-reconstruction',
  }, ComposerEntry)))
  type SceneProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsLocale<typeof namespace>
  function SceneTab({ sessionId, t, useTabInfo }: SceneProps) {
    const { tab, sidebar } = useTabInfo()
    return <Workbench
      key={sessionId} sessionId={sessionId} t={t}
      showToolRail visible={tab.visible}
      uploadGlb={async (file, signal) => {
        if (file.size > 64 * 1024 * 1024) throw new Error('GLB_UPLOAD_TOO_LARGE: 64 MiB')
        const uploaded = await ctx.fileUpload.upload(sessionId as SessionId, file, file.name, signal)
        if (!uploaded.ok) throw new Error(uploaded.error.message)
        return uploaded.value.receiptId
      }}
      revealScene={() => tab.actions.openTab(kind)}
      openFiles={() => tab.actions.openTab('files')}
      openResource={(path, target) => openResource(sessionId, path, target)}
      openHistorySession={openHistorySession}
      openTerminal={() => tab.actions.openTab('terminal')}
      sceneFocus={() => {
        const target = ctx.sidebarRight.commandTarget()
        if (target) ctx.sidebarRight.toggleFullscreen(target)
      }}
      sceneFocusActive={sidebar.fullscreen}
    />
  }
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: kind, locale: namespace,
  }, SceneTab)))
}
