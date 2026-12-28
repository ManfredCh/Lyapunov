export const stageStyle = `
.lya-stage{position:relative;isolation:isolate;flex:1;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;user-select:none;overscroll-behavior:contain;background:var(--lya-chrome);color:var(--lya-text)}
.lya-stage>svg{position:absolute;inset:0;display:block;touch-action:none;cursor:grab;outline-offset:-3px}
.lya-stage>svg:active{cursor:grabbing}
.lya-stage .cs-node{--tone:color-mix(in srgb,var(--kind) 73%,var(--lya-text));color:var(--tone)}
.lya-stage .cs-card{fill:var(--lya-raised);stroke:var(--lya-line-3);vector-effect:non-scaling-stroke}
.lya-stage .cs-node:hover .cs-card{stroke:var(--tone)}
.lya-stage .cs-node[aria-pressed=true] .cs-card{stroke:var(--tone);stroke-width:2;fill:color-mix(in srgb,var(--tone) 6%,var(--lya-raised))}
.lya-stage .cs-title{font-size:14px;font-weight:600;fill:var(--lya-text)}
.lya-stage .cs-caption{font-size:12px;fill:var(--lya-muted)}
.lya-stage .cs-port{cursor:crosshair}
.lya-stage .cs-port:hover .cs-ring,.lya-stage .cs-port[data-ready=true] .cs-ring{stroke-width:3;fill:color-mix(in srgb,currentColor 25%,var(--lya-raised))}
.lya-stage .cs-wire{cursor:pointer;color:var(--lya-muted)}
.lya-stage .cs-wire:hover,.lya-stage .cs-wire[aria-pressed=true]{color:var(--lya-accent)}
.lya-stage .cs-wire:is(:hover,[aria-pressed=true],:focus-visible) .cs-line{stroke-width:3}
.lya-stage :focus-visible{outline:2px solid var(--lya-text);outline-offset:3px}
.lya-stage .cs-tools,.lya-stage .cs-note{position:absolute;left:10px;bottom:10px;max-width:calc(100% - 20px);padding:3px;display:flex;align-items:center;flex-wrap:wrap;gap:2px;background:var(--lya-raised);border:1px solid var(--lya-line-2);border-radius:var(--lya-r-md);box-shadow:var(--lya-shadow-1)}
.lya-stage .cs-tools button{height:28px;min-width:28px;padding:0 6px;border:none;border-radius:var(--lya-r-sm);font:inherit;font-variant-numeric:tabular-nums;background:transparent;color:inherit;cursor:pointer}
.lya-stage .cs-tools button:hover{background:var(--lya-hover)}
.lya-stage .cs-tools button:focus-visible{outline-offset:-2px}
.lya-stage .cs-tools button.cs-remove{color:var(--lya-danger)}
.lya-stage .cs-note{bottom:auto;top:10px;padding:5px 9px;pointer-events:none}
.lya-stage .cs-empty{position:absolute;inset:15% 8%;display:grid;place-items:center;text-align:center;color:var(--lya-muted);pointer-events:none}
`
