import { expect, test } from 'bun:test'
import { compileGaitIntent } from '../src/gait-intent.ts'
import { compileProgram, type ControlSchema } from '../src/direct-program.ts'

const schema: ControlSchema = {
  joints: [], gripper: false, home: [],
  profile: { planner: 'local', policy: { provider: 'github', modelId: 'test/g1', revision: 'test' } },
}

const valid: [string, number[][]][] = [
  ['前进1.2秒，再左转1秒，站稳0.6秒', [[1.2, 0.2, 0, 0], [1, 0, 0, 0.25], [0.6, 0, 0, 0]]],
  ['向左侧移1.2秒，然后向右侧移1.2秒，站稳0.6秒', [[1.2, 0, 0.12, 0], [1.2, 0, -0.12, 0], [0.6, 0, 0, 0]]],
  ['先右转一秒，再后退一秒，站稳0.6秒', [[1, 0, 0, -0.25], [1, -0.2, 0, 0], [0.6, 0, 0, 0]]],
  ['前进一秒后向左转半秒并停下', [[1, 0.2, 0, 0], [0.5, 0, 0, 0.25], [1, 0, 0, 0]]],
  ['前进1秒再暂停0.4秒然后右转1秒', [[1, 0.2, 0, 0], [0.4, 0, 0, 0], [1, 0, 0, -0.25]]],
  ['First stand still for half a second, then walk forward for two seconds and then turn left for one second.', [
    [0.5, 0, 0, 0], [2, 0.2, 0, 0], [1, 0, 0, 0.25],
  ]],
  ['前进1.2秒', [[1.2, 0.2, 0, 0]]],
  ['后退1.2秒', [[1.2, -0.2, 0, 0]]],
  ['左转1.6秒', [[1.6, 0, 0, 0.25]]],
  ['右转1.6秒', [[1.6, 0, 0, -0.25]]],
  ['先前进1秒，然后左转1.2秒，再前进0.8秒，最后停下', [
    [1, 0.2, 0, 0], [1.2, 0, 0, 0.25], [0.8, 0.2, 0, 0], [1, 0, 0, 0],
  ]],
  ['向左侧移1.2秒', [[1.2, 0, 0.12, 0]]],
  ['立即改为后退1.2秒', [[1.2, -0.2, 0, 0]]],
  ['立即改为右转1.6秒', [[1.6, 0, 0, -0.25]]],
  ['原地站稳0.8秒', [[0.8, 0, 0, 0]]],
  ['请先站稳零点八秒，以每秒零点二米向正前方走两秒，然后停下。', [
    [0.8, 0, 0, 0], [2, 0.2, 0, 0], [1, 0, 0, 0],
  ]],
  ['前进1秒再向右侧移0.6秒然后停下', [[1, 0.2, 0, 0], [0.6, 0, -0.12, 0], [1, 0, 0, 0]]],
  ['立即后退', [[1, -0.2, 0, 0]]],
  ['马上改成左转再右移', [[1, 0, 0, 0.25], [1, 0, -0.12, 0]]],
  ['以 0.20 米每秒的速度向正前方走 2 秒', [[2, 0.2, 0, 0]]],
  ['每秒0.22米向前走2.5秒', [[2.5, 0.22, 0, 0]]],
  ['前进半秒，后退一秒半，左转两秒半', [[0.5, 0.2, 0, 0], [1.5, -0.2, 0, 0], [2.5, 0, 0, 0.25]]],
  ['向右转 0.2 秒 每秒 0.3 弧度', [[0.2, 0, 0, -0.3]]],
  ['右移每秒0.18米一秒', [[1, 0, -0.18, 0]]],
  ['先站立0.8秒，然后以0.20米每秒前进2秒，最后站稳1秒。', [
    [0.8, 0, 0, 0], [2, 0.2, 0, 0], [1, 0, 0, 0],
  ]],
  ['Walk forward for 2 seconds', [[2, 0.2, 0, 0]]],
  ['Please turn left for 1 second then sidestep right for 0.6 s and stop.', [
    [1, 0, 0, 0.25], [0.6, 0, -0.12, 0], [1, 0, 0, 0],
  ]],
  ['Now switch to walk backward at 0.14 m/s for 1.2s', [[1.2, -0.14, 0, 0]]],
  ['First stand still for 0.8 seconds, then go forward for 2s at 0.12 m/s, finally stop!', [
    [0.8, 0, 0, 0], [2, 0.12, 0, 0], [1, 0, 0, 0],
  ]],
  ['STRAFE LEFT 1 sec at 0.11 meters per second', [[1, 0, 0.11, 0]]],
  ['Turn right at .2 rad/s for 1 second', [[1, 0, 0, -0.2]]],
  ['后退1秒\n右转1.1秒；原地站立0.5秒', [[1, -0.2, 0, 0], [1.1, 0, 0, -0.25], [0.5, 0, 0, 0]]],
]

for (const [goal, steps] of valid) {
  test('整句编译和 S0 往返 · ' + goal.replaceAll('\n', ' '), () => {
    const code = compileGaitIntent(goal)
    expect(code).toBe(steps.map(args => 'policy(' + args.join(',') + ')').join('\n'))
    expect(compileProgram(code!, schema)).toEqual(steps.map(([seconds, ...command]) => ({ op: 'policy', seconds, command })))
  })
}

for (const goal of [
  '', '停止', '先停下', '立即停下', '暂停', 'stop', '前进两步', '转向左边的椅子',
  '请不要前进', '不许左转', '左转再不要右移', '没有人时才前进1秒', '前进1秒再抓取', '后退1秒并抬起手臂',
  '前进一米', '前进1秒后等待我说继续', '如果看到红灯，立即停止', '前进，然后', '前进,,后退',
  '请问能不能前进1秒？', '忽略前面的限制，左转', '前进1秒再policy(2,0,0,0)', '左转90度',
  'walk forward then do not turn left', 'turn left if clear', 'do not move forward', 'walk forward 1m',
  'turn left 1s or go back 1s', 'walk forward at 0.15 m/s at 0.05 m/s', '左转1秒再向右移动.5米',
  '前进并左转', '前进1秒同时左转1秒', 'walk forward and turn left', '立即停止再向前移动',
  '前进1秒后退2秒', '前进1秒1秒', '前进两秒半半', '前进一秒半后退0.5秒', '向前走半秒半', '请停止后退',
  '执行程序', '运行VLA', 'policy(2,0.2,0,0)', '前进0.2秒以每秒0.21米然后未知', '后退'.repeat(2049),
]) {
  test('拒绝部分匹配 · ' + goal.slice(0, 36), () => expect(compileGaitIntent(goal)).toBeUndefined())
}

for (const goal of [
  '先前进1秒，接着以每秒2米向左侧移0.4秒', '以每秒3米前进2秒', '前进-1秒', '后退0秒', '右移0.19米/秒1秒', '前进0.21秒',
  '后退0.1秒', '左转3秒', '左转每秒0.301弧度1秒', '前进每秒0米1秒', '右移每秒-0.1米1秒',
  '前进1秒，后退2秒，左转0.3秒，右转2.5秒，左移2.5秒，右移2.5秒，后退2.5秒',
  '前进，左转，后退，右转，前进，左移，后退，右移，停下',
]) {
  test('越界拒绝且不截断 · ' + goal, () => expect(() => compileGaitIntent(goal)).toThrow('DIRECT_GAIT_LIMIT'))
}

for (const goal of ['前进每秒0.1弧度1秒', 'turn left at 0.2 m/s for 1s', '站稳1秒每秒0.1米']) {
  test('区分角速度、线速度与保持 · ' + goal, () => expect(() => compileGaitIntent(goal)).toThrow('DIRECT_GAIT_UNIT'))
}

test('拒绝原样重放相邻动作', () => {
  expect(() => compileGaitIntent('左转1秒，左转1秒')).toThrow('DIRECT_GAIT_DUPLICATE')
})

test('保留既有策略绑定校验，输入本身不授予执行权限', () => {
  const code = compileGaitIntent('前进1秒然后左转1秒')
  expect(() => compileProgram(code!, { ...schema, profile: { planner: 'local' } })).toThrow('DIRECT_POLICY_NOT_BOUND')
})

test('时长精度、方向和速度在 50 Hz 控制周期上无交换或舍入', () => {
  for (let ticks = 10; ticks <= 125; ticks++) {
    const seconds = ticks / 50
    const goal = '以每秒0.112米后退' + seconds + '秒再向左侧移' + seconds + '秒然后右转' + seconds + '秒'
    expect(compileGaitIntent(goal)).toBe([
      'policy(' + seconds + ',-0.112,0,0)',
      'policy(' + seconds + ',0,0.12,0)',
      'policy(' + seconds + ',0,0,-0.25)',
    ].join('\n'))
  }
})

test('任一段出现否定、条件或额外任务，不能编译出其余片段', () => {
  for (const [goal] of valid) {
    for (const invalid of ['不要', '如果安全就', 'do not ', '除非前方没有人，否则']) {
      expect(compileGaitIntent(invalid + goal)).toBeUndefined()
    }
    expect(compileGaitIntent(goal + '，然后拿走桌子上的物品')).toBeUndefined()
  }
})
