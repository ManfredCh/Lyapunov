/** 复用工作台主题与按钮层级，仅限定本工具页的布局。 */
export const reconstructionStyle = `
.lya-recon{box-sizing:border-box;flex:1;min-height:0;display:grid;align-content:start;grid-template-columns:minmax(0,1fr);gap:14px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;padding:12px 14px 22px;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.lya-recon>section,.lya-recon details[open]{display:grid;grid-template-columns:minmax(0,1fr);gap:8px}
.lya-recon>section+section{border-top:1px solid var(--lya-line-2);padding-top:12px}
.lya-recon .rc-line,.lya-recon label{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px}
.lya-recon :is(button,select,input){max-width:100%;white-space:normal}
.lya-recon .rc-sampling{padding:6px 8px;border-left:2px solid var(--lya-accent);background:var(--lya-hover)}
.lya-recon :is(button,select,input,summary):focus-visible{outline:2px solid var(--lya-accent);outline-offset:1px}
.lya-recon summary{padding-block:5px}
.lya-recon button.rc-drop{display:grid;justify-items:center;gap:4px;padding:16px 8px;border:1px dashed var(--lya-line-3);background:var(--lya-hover);border-radius:var(--lya-r-md)}
.lya-recon[data-drag] button.rc-drop{border-color:var(--lya-accent);background:var(--lya-accent-soft)}
.lya-recon .rc-files{display:grid;gap:4px;max-height:216px;overflow:auto;scrollbar-width:thin;padding:3px}
.lya-recon .rc-file{display:grid;grid-template-columns:42px minmax(0,1fr) 30px;gap:8px;align-items:center}
.lya-recon .rc-file :is(img,video){width:42px;height:38px;object-fit:cover;border-radius:var(--lya-r-sm);background:var(--lya-active)}
.lya-recon .rc-file button{padding:3px;font-size:16px}
.lya-recon .rc-name{display:block;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.lya-recon .rc-presets{display:flex;flex-wrap:wrap;gap:3px;padding:3px;background:var(--lya-hover);border-radius:var(--lya-r-md)}
.lya-recon .rc-presets button{flex:1 1 96px}
.lya-recon .rc-presets button[aria-pressed=true]{background:var(--lya-bg);border-color:var(--lya-line-2);font-weight:600}
.lya-recon .rc-result{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(105px,100%),1fr));gap:8px;margin:0}
.lya-recon .rc-result dd{margin:0;font-weight:600}
.lya-recon progress{width:100%;height:6px;accent-color:var(--lya-accent)}
.lya-recon [role=alert]{border-left:2px solid var(--lya-danger);padding-left:8px;white-space:pre-wrap}
`
