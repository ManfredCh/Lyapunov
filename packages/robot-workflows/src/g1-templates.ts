import type { CanvasCommand, CanvasTemplate, ControlCanvas } from './control-canvas.ts'

function command(seconds: number, vx = 0, vy = 0, yaw = 0): CanvasCommand {
  return { seconds, vx, vy, yaw }
}

function template(info: Omit<CanvasTemplate, 'canvas'>, ...commands: CanvasCommand[]): CanvasTemplate {
  return {
    ...info,
    canvas: {
      version: 1,
      name: info.title,
      nodes: [
        {
          id: 's2', kind: 's2', x: 48, y: 72, label: 'S2',
          config: { source: 'builtin', preset: 'feedback', focus: info.description },
        },
        { id: 'policy', kind: 'policy', x: 48, y: 248, label: 'Policy', config: { source: 'bound' } },
        { id: 's0', kind: 's0', x: 328, y: 160, label: 'S0', config: { commands, repeat: 1 } },
        {
          id: 'robot', kind: 'robot', x: 608, y: 160, label: 'Unitree G1',
          config: { robot: 'unitree_g1', entityId: '' },
        },
      ],
      edges: [
        { id: 's2-s0', from: 's2', to: 's0' },
        { id: 'policy-s0', from: 'policy', to: 's0' },
        { id: 's0-robot', from: 's0', to: 'robot' },
      ],
    },
  }
}

export const G1_TEMPLATES: CanvasTemplate[] = [
  template({
    id: 'g1-stand', title: '原地站稳', titleEn: 'Stand still',
    description: '原地保持站立，观察身体晃动和脚下漂移。',
    descriptionEn: 'Hold a standing pose and check for sway and drift.',
  }, command(3)),
  template({
    id: 'g1-forward', title: '短距前行', titleEn: 'Walk forward',
    description: '站稳后向前直行一小段，再停稳。',
    descriptionEn: 'Settle, walk straight ahead a short distance, then stop.',
  }, command(0.8), command(2, 0.2), command(1)),
  template({
    id: 'g1-shuttle', title: '前进后退', titleEn: 'Walk forward and back',
    description: '站稳后向前走，短暂停步，再后退并站稳。',
    descriptionEn: 'Settle, walk forward, pause, then step back and stop.',
  }, command(0.8), command(1.4, 0.2), command(0.4), command(1.2, -0.18), command(1)),
  template({
    id: 'g1-turn', title: '左转校向', titleEn: 'Turn left',
    description: '站稳后原地缓慢左转，停下并保持新朝向。',
    descriptionEn: 'Settle, turn slowly to the left in place, then hold the new heading.',
  }, command(0.8), command(2, 0, 0, 0.25), command(1)),
  template({
    id: 'g1-sidestep', title: '侧移回正', titleEn: 'Sidestep and return',
    description: '站稳后向左侧移，短暂停步，再向右移回并站稳。',
    descriptionEn: 'Settle, sidestep left, pause, then step right and stop.',
  // 实测 G1 的减速段仍有侧移，返程减速以减小越过起点的距离。
  }, command(0.8), command(1.2, 0, 0.18), command(0.4), command(1.2, 0, -0.11), command(1)),
]

export function g1Canvas(id: string, entityId = ''): ControlCanvas {
  const item = G1_TEMPLATES.find(t => t.id === id)
  if (!item) throw Error('G1_TEMPLATE_NOT_FOUND')
  const canvas = structuredClone(item.canvas)
  canvas.nodes.find(node => node.kind === 'robot')!.config.entityId = entityId
  return canvas
}
