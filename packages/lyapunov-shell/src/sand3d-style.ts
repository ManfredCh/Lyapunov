/** 只限定资产生成器的布局，沿用工作台的字体、主题与主按钮。 */
export const sand3dStyle = `
.lya-sand3d{box-sizing:border-box;min-height:0;flex:1;display:grid;grid-template-columns:minmax(0,1fr);align-content:start;gap:12px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;padding:10px 14px 22px;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.lya-sand3d section{display:grid;grid-template-columns:minmax(0,1fr);gap:8px}
.lya-sand3d section+section{border-top:1px solid var(--lya-line-2);padding-top:12px}
.lya-sand3d .sand-line{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px}
.lya-sand3d :is(button,input,textarea,select,a){min-width:0;max-width:100%;white-space:normal}
.lya-sand3d :is(button,input,textarea,select,a):focus-visible{outline:2px solid var(--lya-accent);outline-offset:1px}
.lya-sand3d :is(input,textarea,select){width:100%;min-height:30px}
.lya-sand3d textarea{resize:vertical;min-height:66px;max-height:240px;white-space:pre-wrap;line-height:1.45}
.lya-sand3d button{min-height:30px;font:inherit;cursor:pointer;border-radius:var(--lya-r-sm);color:inherit;background:transparent;border:1px solid transparent}
.lya-sand3d button.sand-outline{border-color:var(--lya-line-3)}
.lya-sand3d button:not(:disabled):hover{background:var(--lya-hover)}
.lya-sand3d button:disabled{opacity:.5;cursor:default}
.lya-sand3d .sand-line button,.lya-sand3d .sand-reset{justify-self:start;padding-inline:4px;color:var(--lya-muted)}
.lya-sand3d .sand-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(124px,100%),1fr));align-items:end;gap:8px 10px}
.lya-sand3d .sand-fields label{display:grid;grid-template-columns:minmax(0,1fr);gap:4px}
.lya-sand3d .sand-fields input[type=number]{width:100%}
.lya-sand3d .sand-colour{display:flex;align-items:center;gap:6px;min-height:30px;font-size:12px}
.lya-sand3d .sand-colour input{width:38px;cursor:pointer}
.lya-sand3d [role=alert]{border-left:2px solid var(--lya-danger);padding-left:8px;white-space:pre-wrap}
.lya-sand3d progress{width:100%;height:6px;accent-color:var(--lya-accent)}
.lya-sand3d .sand-view{position:relative;background:#273441;border-radius:var(--lya-r-md);height:200px;overflow:hidden}
.lya-sand3d .sand-view[data-phase=failed]{height:0}
.lya-sand3d .sand-view canvas{display:block;width:100%;height:100%}
.lya-sand3d .sand-view .lya-viewer-navigation{display:none!important}
.lya-sand3d .sand-files{display:flex;align-items:center;flex-wrap:wrap;gap:6px 12px}
.lya-sand3d .sand-files a{color:var(--lya-accent);padding-block:4px;text-underline-offset:3px}
`
