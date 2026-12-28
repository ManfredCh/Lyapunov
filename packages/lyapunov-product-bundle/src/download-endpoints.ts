/** 浏览器与安装器共用的只读下载来源。切换地区不会改变已经安装的包。 */
export type DownloadRegion = "zh_CN" | "en_US"
export const BRUSH_ARCHIVE = "brush-app-x86_64-unknown-linux-gnu.tar.xz"
export const HF_MIRROR = "https://hf-mirror.com"

export function huggingFaceEndpoint(region: DownloadRegion): string {
  if (region === "zh_CN") return HF_MIRROR
  if (region === "en_US") return "https://huggingface.co"
  throw Error("不支持的下载地区")
}

const cn = [
  "https://pypi.tuna.tsinghua.edu.cn/simple",
  "https://mirrors.ustc.edu.cn/pypi/simple",
  "https://mirrors.aliyun.com/pypi/simple",
] as const
const us = ["https://pypi.org/simple"] as const

export function pythonIndexes(region: DownloadRegion): readonly string[] {
  if (region === "zh_CN") return cn
  if (region === "en_US") return us
  throw Error("不支持的下载地区")
}

export function pythonIndex(region: DownloadRegion): string {
  return pythonIndexes(region)[0]!
}

// 两区均支持已校验的离线归档，线上只走官方发布，不透传第三方代理。
export function brushArchiveUrl(region: DownloadRegion): string {
  if (region !== "zh_CN" && region !== "en_US") throw Error("不支持的下载地区")
  return "https://github.com/ArthurBrussee/brush/releases/download/v0.3.0/" + BRUSH_ARCHIVE
}

export function downloadSources(region: DownloadRegion): { name: string; url: string }[] {
  const primary = pythonIndex(region)
  return [
    ...pythonIndexes(region).map((url, i) => ({
      name: region === "zh_CN" ? ["PyPI · TUNA", "PyPI · USTC", "PyPI · Aliyun"][i]! : "PyPI",
      url,
    })),
    ...["pycolmap", "sand3d", "bpy"].map(name => ({ name, url: primary + "/" + name + "/" })),
    { name: "Brush 0.3.0", url: brushArchiveUrl(region) },
    { name: "Hugging Face", url: huggingFaceEndpoint(region) },
  ]
}
