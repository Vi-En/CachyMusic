import { isFirefox, isMobileDevice } from '../utils.js';


export function setCanvasShadowBlur(ctx, requested) {
    const blur = Number.isFinite(requested) ? Math.max(0, requested) : 0;
    ctx.shadowBlur = isFirefox || isMobileDevice ? 0 : Math.min(blur, 3);
}
