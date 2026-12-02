import { displayBand } from '../spectrum-bands.js';
import { setCanvasShadowBlur } from './canvas-shadow.js';
// Shared drawing primitives for the five quieter editions. All dimensions are
// relative to the circular record; callers supply only existing analyser data.
const TAU = Math.PI * 2;
export function circle(ctx, r, fill, stroke, lineWidth = .008) {
    ctx.beginPath(); ctx.arc(0, 0, r, 0, TAU);
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.lineWidth = lineWidth; ctx.strokeStyle = stroke; ctx.stroke(); }
}
export function ring(ctx, r, color, lineWidth = .008, start = 0, end = TAU) {
    ctx.beginPath(); ctx.arc(0, 0, r, start, end);
    ctx.lineWidth = lineWidth; ctx.strokeStyle = color; ctx.stroke();
}
export function bandLevel(bands, index, count, playing, fallback = 0) {
    if (!playing) return 0;
    const value = bands?.length ? displayBand(bands, index, count) : fallback;
    return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
}
export function radialBars(ctx, bands, playing, count, inner, travel, color, fallback = 0, width = .012) {
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineCap = 'round';
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
        const angle = -Math.PI / 2 + TAU * i / count;
        const level = bandLevel(bands, i, count, playing, fallback);
        const outer = inner + .012 + travel * level;
        const x = Math.cos(angle), y = Math.sin(angle);
        ctx.moveTo(x * inner, y * inner); ctx.lineTo(x * outer, y * outer);
    }
    ctx.stroke();
}
export function label(ctx, text, y, color, size = .07, font = 'system-ui, sans-serif') {
    ctx.fillStyle = color; ctx.font = `500 ${size}px ${font}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(text, 0, y);
}
export function drawDial(ctx, width, height, draw) {
    const r = Math.min(width, height) / 2;
    if (r <= 0) return;
    ctx.save();
    try { ctx.translate(width / 2, height / 2); ctx.scale(r, r); setCanvasShadowBlur(ctx, 0); draw(ctx); }
    finally { ctx.restore(); }
}
// Small dock uses the same design, without duplicating art or maintaining a second scene.
export function createDock(drawCore) {
    return function drawDockScene(ctx, cx, cy, scale, playing, now, dt, beat, snare, bass, mid, treble, bands) {
        const size = 78 * scale;
        ctx.save();
        try { ctx.translate(cx - size / 2, cy - size / 2); drawCore(ctx, size, size, playing, now, dt, beat, snare, bass, mid, treble, 1, bands); }
        finally { ctx.restore(); }
    };
}

// Independent, bounded motion clocks per canvas and per scene. No timers,
// random frame jumps, or shared dock/core phase. Reduced motion is static.
const media = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
const unit = v => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
export function motionClock() {
    const states = new WeakMap();
    return (ctx, playing, dt, beat, snare, bass, mid, treble, fidelity = 1) => {
        const flag = globalThis.document?.documentElement?.dataset?.reducedMotion;
        const reduced = flag === 'true' || (flag !== 'false' && media?.matches);
        let s = states.get(ctx);
        if (!s) { s = { phase: 0, kick: 0, snap: 0, low: 0, mid: 0, high: 0, energy: 0 }; states.set(ctx,s); }
        if (reduced) { Object.assign(s,{phase:0,kick:0,snap:0,low:0,mid:0,high:0,energy:0}); return s; }
        const step = Math.max(0,Math.min(.1,Number.isFinite(dt)?dt:0));
        const f = playing ? unit(fidelity) : 0;
        for (const [key,v] of [['kick',beat],['snap',snare],['low',bass],['mid',mid],['high',treble],['energy',.45*bass+.35*mid+.2*treble]]) {
            const target = unit(v)*f;
            // Slower luminance/shape decay; no hard beat-triggered flashes.
            s[key] += (target-s[key]) * -Math.expm1(-step*(target>s[key]?12:4));
        }
        if (playing) s.phase += step * unit(fidelity) * (.24 + .85*s.energy);
        return s;
    };
}
export function ellipse(c,x,y,rx,ry,fill,stroke=null,width=.005) {
    c.beginPath();c.ellipse(x,y,rx,ry,0,0,TAU);
    if(fill){c.fillStyle=fill;c.fill();}if(stroke){c.strokeStyle=stroke;c.lineWidth=width;c.stroke();}
}
export function pathFill(c,fill,stroke=null,width=.004) {
    c.fillStyle=fill;c.fill();if(stroke){c.strokeStyle=stroke;c.lineWidth=width;c.stroke();}
}
