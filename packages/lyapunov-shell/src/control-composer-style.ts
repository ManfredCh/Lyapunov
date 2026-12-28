export const composerStyle = `
.lya-composer {position:absolute; inset:0; isolation:isolate; z-index:18; container:cc / inline-size; display:flex; flex-direction:column; background:var(--lya-bg,#fff); color:var(--lya-text); font:13px/1.45 var(--lya-font-ui,system-ui); --cc-line:var(--lya-line-2,#e1e4eb);--cc-soft:color-mix(in srgb,var(--lya-text) 4%,var(--lya-bg));--cc-tint:color-mix(in srgb,var(--lya-accent) 10%,var(--lya-bg))}
.lya-composer[hidden]{display:none}
.lya-composer *{box-sizing:border-box;min-width:0}
.lya-composer button {cursor:pointer} .lya-composer button:disabled {cursor:default;opacity:.48}
.lya-composer :focus-visible{outline:2px solid var(--lya-accent);outline-offset:1px}
.lya-composer .cc-bar,.lya-composer .cc-foot,.lya-composer .cc-tabs{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:8px 10px;border-bottom:1px solid var(--cc-line);flex-shrink:0}
.lya-composer .cc-bar{position:relative;z-index:2}
.lya-composer .cc-bar strong{font-size:14px;white-space:nowrap}
.lya-composer .cc-bar input{flex:auto;width:112px;max-width:230px;border:1px solid transparent;background:transparent;padding:6px 7px;border-radius:5px;color:var(--lya-text);font:inherit}
.lya-composer .cc-bar input:hover,.lya-composer .cc-bar input:focus{border-color:var(--cc-line)}
.lya-composer .cc-gap{flex:1}
.lya-composer .cc-bar button,.lya-composer .cc-foot button,.lya-composer .cc-tabs button,.lya-composer .cc-action,.lya-composer .cc-file{display:inline-flex;align-items:center;justify-content:center;gap:5px;white-space:nowrap;background:transparent;border:1px solid transparent;color:var(--lya-text);border-radius:6px;min-height:29px;padding:4px 8px;font:inherit;font-size:12px}
.lya-composer .cc-file{cursor:pointer}
.lya-composer .cc-bar button:hover,.lya-composer .cc-foot button:hover,.lya-composer .cc-tabs button:hover,.lya-composer .cc-action:hover,.lya-composer .cc-file:hover{background:var(--cc-soft)}
.lya-composer button[aria-pressed=true].cc-switch,.lya-composer .cc-tabs button[aria-pressed=true]{background:var(--cc-tint);color:var(--lya-accent);font-weight:600}
.lya-composer .cc-foot button.cc-primary,.lya-composer .cc-bar button.cc-primary{background:var(--lya-emphasis);color:var(--lya-emphasis-fg);padding-inline:14px;font-weight:600}
.lya-composer .cc-foot button.cc-primary:hover:not(:disabled),.lya-composer .cc-bar button.cc-primary:hover:not(:disabled){background:var(--lya-emphasis-hover);color:var(--lya-emphasis-fg)}
.lya-composer .cc-foot .cc-stop{border-color:#d55757;color:#d95353}
.lya-composer .cc-main{display:flex; flex:1;min-height:0;position:relative;overflow:hidden}
.lya-composer .cc-palette{width:193px;border-right:1px solid var(--cc-line);flex-shrink:0;background:var(--lya-bg);z-index:4}
.lya-composer .cc-stage{min-height:0;flex:1;display:flex;flex-direction:column;position:relative}
.lya-composer .cc-inspector{display:flex;flex-direction:column;background:var(--lya-bg);width:255px;border-left:1px solid var(--cc-line);flex-shrink:0;z-index:4;overflow:hidden}
.lya-composer .cc-tabs{padding:7px;border-color:var(--cc-line)}
.lya-composer .cc-tabs button{padding:4px 8px}
.lya-composer .cc-inspector .lya-inspector{min-height:0;overscroll-behavior:contain}
.lya-composer .cc-info{min-height:0;overflow:auto;padding:12px;overflow-wrap:anywhere}
.lya-composer .cc-info p{margin:7px 0;line-height:1.65}
.lya-composer .cc-info small,.lya-composer .cc-muted{font-size:12px;color:var(--lya-muted)}
.lya-composer .cc-program{font:12px/1.7 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;margin:9px 0;padding:10px;background:var(--cc-soft);border-radius:7px;max-height:38vh;overflow:auto}
.lya-composer .cc-metrics{display:grid;grid-template-columns:1fr 1fr;gap:7px;padding-block:10px}
.lya-composer .cc-metrics div{display:grid;grid-template-rows:auto 1fr;align-items:start;font-variant-numeric:tabular-nums}
.lya-composer .cc-metrics b{font-size:16px;font-weight:550}
.lya-composer .cc-skill-picker{display:grid;gap:5px;padding:8px 10px 0;font-size:12px}
.lya-composer .cc-skill-picker select{width:100%;min-width:0;min-height:30px;font:inherit;color:inherit;background:var(--lya-bg);border:1px solid var(--cc-line);border-radius:5px}
.lya-composer .cc-skill-sequence{display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin:6px 0}
.lya-composer .cc-skill-order{display:flex;align-items:center;padding:7px 10px 0;gap:4px;font-size:12px;flex-wrap:wrap}
.lya-composer .cc-skill-order span{margin-right:auto}
.lya-composer .cc-skill-order .cc-action,.lya-composer .cc-skill-sequence button{font:inherit;color:var(--lya-text);border:1px solid var(--cc-line);border-radius:var(--lya-r-sm,6px);min-width:0;max-width:100%;white-space:normal;overflow-wrap:anywhere;padding:4px 7px;min-height:28px;background:var(--cc-soft)}
.lya-composer .cc-skill-sequence button:hover,.lya-composer .cc-skill-order .cc-action:enabled:hover{color:var(--lya-accent);background:var(--cc-tint)}
.lya-composer .cc-lane+.cc-lane{border-top:1px solid var(--cc-line);margin-top:15px;padding-top:15px}
.lya-composer .cc-foot{gap:6px;border:0;border-top:1px solid var(--cc-line);min-height:48px;max-height:36%;overflow:auto}
.lya-composer .cc-status{flex:auto;max-width:100%;font-size:12px;line-height:1.5;overflow-wrap:anywhere;flex-basis:124px}
.lya-composer .cc-status[data-ok=true]{color:var(--lya-accent)}
.lya-composer .cc-alert{color:var(--lya-error,#c14441);font-size:12px;max-width:100%;overflow-wrap:anywhere}
.lya-composer .cc-foot input,.lya-composer .cc-foot select,.lya-composer .cc-info select {border:1px solid var(--cc-line);border-radius:5px;color:inherit;background:var(--lya-bg);min-height:30px;padding:5px 7px;font-size:12px}
.lya-composer .cc-foot input{flex:1 1 165px;max-width:340px}
.lya-composer .cc-foot select{max-width:146px}
.lya-composer .cc-foot .cc-boundary{border:1px solid var(--cc-line)}
.lya-composer .cc-panel-note{padding:0 12px 12px;color:var(--lya-muted);font-size:12px;line-height:1.6}
.lya-composer .cc-note{overflow-wrap:anywhere;color:var(--lya-muted);padding:6px 11px;background:var(--cc-soft);font-size:12px;border-top:1px solid var(--cc-line)}
.lya-composer .cc-notes{flex-shrink:0;max-height:24%;overflow:auto;overscroll-behavior:contain}
.lya-composer .cc-notes .cc-note{max-height:none}
.lya-composer .cc-notes .cc-note+.cc-note{padding-top:0;border-top:none}
.lya-composer .cc-layer{align-self:flex-end;height:100%;width:296px;display:flex;flex-direction:column;background:var(--lya-bg);border-left:1px solid var(--cc-line);pointer-events:auto;box-shadow:-4px 0 12px #0001}
.lya-composer[data-compact=true]{background:transparent;pointer-events:none}
.lya-composer .cc-layer .lya-inspector{flex:1;min-height:0}.lya-composer .cc-layer .cc-foot{flex-shrink:0}
.lya-composer .cc-layer .cc-foot button{flex:1}
.lya-composer .cc-layer .cc-bar{flex-shrink:0}.lya-composer .cc-layer .cc-bar strong{white-space:normal}
/* 在对话与场景并排时，代码与回读放到底部，给连线留出横向空间。 */
@container cc (min-width:791px) and (max-width:1129px){
 .lya-composer .cc-main[data-library=true]:is([data-pane=code],[data-pane=run]){display:grid;grid-template-columns:auto minmax(0,1fr);grid-template-rows:minmax(0,1fr) min(34%,245px)}
 .lya-composer .cc-main[data-library=true]:is([data-pane=code],[data-pane=run]) .cc-palette{grid-row:1 / 3;min-height:0;overflow:hidden}
 .lya-composer .cc-main[data-library=true]:is([data-pane=code],[data-pane=run]) .cc-inspector{grid-column:2;width:100%;border:0;border-top:1px solid var(--cc-line);min-height:0}
 .lya-composer .cc-main[data-library=true] .cc-metrics{grid-template-columns:repeat(auto-fit,minmax(92px,1fr))}
 .lya-composer .cc-main[data-library=true] .cc-lane{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto;gap:4px 10px;align-items:center;margin-bottom:5px}
 .lya-composer .cc-main[data-library=true] .cc-lane strong,.lya-composer .cc-main[data-library=true] .cc-lane p{grid-column:1 / 3;margin:0}
 .lya-composer .cc-main[data-library=true] .cc-lane pre{grid-column:1 / 3;grid-row:3 / 5;margin:0;max-height:118px}
 .lya-composer .cc-main[data-library=true] .cc-lane button{grid-column:3;background:var(--cc-soft)}
 .lya-composer .cc-main[data-library=true] .cc-info{padding:8px 14px}
}
@container cc (max-width:895px){
.lya-composer .cc-palette{width:180px}.lya-composer .cc-inspector{width:240px}
.lya-composer .cc-secondary{display:none}
}
@container cc (max-width:790px){
.lya-composer .cc-inspector,.lya-composer .cc-palette{position:absolute;top:0;bottom:0;box-shadow:0 3px 25px #0002}
.lya-composer .cc-palette{left:0;max-width:82%;width:215px}.lya-composer .cc-inspector{right:0;max-width:90%;width:278px}
.lya-composer .cc-tabs button{font-size:12px}
.lya-composer .cc-bar{gap:3px;padding:6px}
.lya-composer .cc-foot{padding:7px}
.lya-composer .cc-bar input{max-width:150px}
}
@container cc (max-width:485px){
.lya-composer .cc-bar input{flex:1;width:70px;min-width:96px}
.lya-composer .cc-bar strong{font-size:13px}
.lya-composer .cc-foot .cc-status{flex-basis:100%}
.lya-composer .cc-layer{width:min(100%,312px)}
.lya-composer .cc-bar button,.lya-composer .cc-foot button{padding-inline:7px}
.lya-composer .cc-note{padding:5px 7px;max-height:21%;overflow:auto;flex-shrink:0}
}

.lya-composer[data-mission=true]{inset:0 0 0 auto;width:min(100%,840px);border-left:1px solid var(--cc-line);box-shadow:-4px 0 16px #0000000d}
.lya-composer .cm-view{display:flex;flex-direction:column;flex:1;min-height:0;overflow:auto;overflow-wrap:anywhere}
.cm-view :is(button,input,select,textarea){font:inherit;color:inherit;background:var(--lya-bg);border:1px solid var(--cc-line);border-radius:var(--lya-r-sm,6px);padding:6px 9px;max-width:100%}
.cm-view button:enabled:hover{background:var(--cc-soft);border-color:var(--lya-muted)}
.cm-view button.cm-primary{color:var(--lya-emphasis-fg);background:var(--lya-emphasis);border-color:var(--lya-emphasis)}
.cm-view button.cm-primary:enabled:hover{background:var(--lya-emphasis-hover)}
.cm-view button[data-testid=mission-stop]{border-color:var(--lya-danger,#c14441);color:var(--lya-danger,#c14441)}
.cm-view :is(.cm-top,.cm-config,.cm-actions,.cm-heading,.cm-line,.cm-tabs){display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.cm-view .cm-top,.cm-view .cm-config{padding:12px 16px;border-bottom:1px solid var(--cc-line);flex:none}
.cm-view .cm-top strong{font-size:16px}
.cm-view .cm-top span{flex:auto;color:var(--lya-muted);max-width:34%;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
.cm-view .cm-top select{max-width:42%}
.cm-view .cm-top button:last-child{margin-left:auto}
.cm-view .cm-config{font-size:12px;gap:6px 14px;max-height:29%;overflow:auto}
.cm-view .cm-config label{display:inline-flex;align-items:center;gap:6px;max-width:100%}
.cm-view .cm-config input[type=number]{width:76px}
.cm-view .cm-config input[type=checkbox]{margin:1px;width:16px;height:16px;accent-color:var(--lya-accent)}
.cm-view .cm-config input:invalid{border-color:var(--lya-danger,#c14441)}
.cm-view :is(small,.cm-hint,.cm-empty,.cm-line){color:var(--lya-muted);font-size:12px}
.cm-view .cm-hint{flex-basis:100%}
.cm-view .cm-tabs{display:none}
.cm-view .cm-columns{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.14fr);flex:1;min-height:138px}
.cm-view .cm-stream{display:flex;flex-direction:column;min-height:0}
.cm-view .cm-stream+.cm-stream{border-left:1px solid var(--cc-line)}
.cm-view .cm-heading{padding:8px 14px;border-bottom:1px solid var(--cc-line);min-height:43px}
.cm-view .cm-heading button{margin-left:auto;padding:3px 7px;font-size:12px}
.cm-view .cm-scroll{padding:0 14px;overflow:auto;overscroll-behavior:contain;min-height:0;flex:1;scrollbar-gutter:stable}
.cm-view .cm-scroll:focus-visible{outline-offset:-2px}
.cm-view .cm-scroll article{padding:10px 0;border-bottom:1px solid var(--cc-line)}
.cm-view .cm-scroll article[data-kind=error] .cm-text{color:var(--lya-danger,#c14441)}
.cm-view .cm-scroll article[data-layer=human]{background:var(--cc-tint);padding:10px;margin:8px 0;border-radius:8px;border:none}
.cm-view .cm-line b{color:var(--lya-accent)}
.cm-view .cm-line time{margin-left:auto;font-variant-numeric:tabular-nums}
.cm-view .cm-text{white-space:pre-wrap;line-height:1.6;margin-top:5px}
.cm-view .cm-compose{border-top:1px solid var(--cc-line);padding:10px 16px 14px;display:grid;gap:6px;flex:none}
.cm-view .cm-compose label{display:flex;flex-direction:column;align-items:stretch;gap:3px;width:100%;font-weight:600;white-space:nowrap}
.cm-view .cm-compose textarea{display:block;font-weight:400;width:100%;line-height:1.5;resize:vertical;min-height:86px;max-height:32vh;margin-top:2px;white-space:pre-wrap;overflow-wrap:anywhere}
.cm-view .cm-active{display:flex;align-items:center;gap:8px;font-size:12px}
.cm-view .cm-active span{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cm-view .cm-active button{padding-block:3px}
.cm-view .cm-state{font-size:12px;max-height:62px;overflow:auto;color:var(--lya-accent)}
.cm-view .cm-state[role=alert]{color:var(--lya-danger,#c14441)}
.cm-view .cm-actions{justify-content:end}
.cm-view .cm-actions small{margin-right:auto}
@container cc (max-width:610px){
 .cm-view :is(.cm-top,.cm-config,.cm-compose,.cm-tabs){padding:7px 9px;gap:6px}
 .cm-view .cm-top strong{font-size:14px}
 .cm-view .cm-top span{max-width:26%}
 .cm-view button{padding:5px 7px;font-size:12px}
 .cm-view .cm-tabs{display:flex;border-bottom:1px solid var(--cc-line)}
 .cm-view .cm-tabs button[aria-pressed=true]{color:var(--lya-accent);background:var(--cc-tint);border-color:transparent;font-weight:600}
 .cm-view .cm-columns{grid-template-columns:minmax(0,1fr)}
 .cm-view .cm-stream+.cm-stream{border-left:0}
 .cm-view .cm-columns[data-view=dialog] .cm-stream:last-child,.cm-view .cm-columns[data-view=events] .cm-stream:first-child,.cm-view .cm-actions small{display:none}
 .cm-view .cm-heading{min-height:0;padding:0 10px;border-bottom:0}
 .cm-view .cm-heading:has(button){padding-block:5px}
 .cm-view .cm-heading strong,.cm-view .cm-heading small{display:none}
 .cm-view .cm-compose textarea{min-height:56px;max-height:108px}
 .cm-view .cm-scroll{padding:0 10px}
}
`
