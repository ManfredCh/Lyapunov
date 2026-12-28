import type { CanvasTranslate } from '../../robot-workflows/src/control-canvas.ts'
import { huggingFaceEndpoint, type DownloadRegion } from '../../lyapunov-product-bundle/src/download-endpoints.ts'

// 仅显示模型卡与官方代码。运行路由只取当前 DSH 会话，不根据模型卡隐式切换。
const sources = [
  ['BAAI/RoboBrain2.5-4B','FlagOpen/RoboBrain2.5','具身推理与目标定位 · Qwen3-VL','Embodied reasoning and grounding · Qwen3-VL'],
  ['kagakouko/Spatial-Interactor-Qwen3-VL-4B','ZJU-OmniAI/Spatial-Interactor','空间关系与交互推理 · Qwen3-VL','Spatial interactions · Qwen3-VL'],
  ['allenai/Molmo3-4B','allenai/molmo3','多视角空间理解，需兼容服务','Multi-view grounding, requires a compatible server'],
  ['tencent/HY-Embodied-0.5-X','Tencent-Hunyuan/HY-Embodied','具身视觉推理，需兼容服务','Embodied vision, requires a compatible server'],
] as const

export function S2ModelSources({tr,region}:{tr:CanvasTranslate;region?:DownloadRegion}) {
  return <details data-testid="s2-model-sources" style={{ minWidth:0,overflowWrap:'anywhere' }}>
    <summary style={{cursor:'pointer'}}>{tr('S2 模型与下载来源','S2 models and downloads')}</summary>
    <small>{tr('以下是候选模型。部署后，在「设置 → 模型」配置兼容服务并在会话中选择。此处不会下载权重或更换模型。','Deploy a candidate, add its compatible endpoint in Settings → Models and select it in this session. Links do not install or switch models.')}</small>
    {sources.map(([id,repo,zh,en])=><div key={id} style={{marginTop:10}}>
      <strong>{id.split('/')[1]}</strong>
      <div>{tr(zh,en)}</div>
      {region&&<a href={huggingFaceEndpoint(region)+'/'+id} target="_blank" rel="noopener noreferrer">{tr('模型卡和权重','Model card and weights')} ↗</a>}
      {region&&' · '}<a href={'https://github.com/'+repo} target="_blank" rel="noopener noreferrer">{tr('项目源码','Repository')} ↗</a>
    </div>)}
  </details>
}
