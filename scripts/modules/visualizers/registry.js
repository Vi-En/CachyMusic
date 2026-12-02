// A single lazy renderer per saved theme. No theme code loads in artwork mode.
import { VALID_THEME_IDS, normalizeThemeId } from '../theme-catalog.js';
import { getActiveCustomTheme } from '../custom-theme-engine.js';

const loaders = {
    'night-district': () => import('./night-district.js'),
    'afterimage-runner': () => import('./afterimage-runner.js'),
    'capri-signal': () => import('./capri-signal.js'),

    'indigo-tide': () => import('./indigo-tide.js'),

    'vernal': () => import('./vernal.js'),
    'solstice': () => import('./solstice.js'),
    'harvest': () => import('./harvest.js'),
    'frost': () => import('./frost.js'),

    'default': () => import('./studio.js'),
    'carbon-signal': () => import('./carbon-signal.js'),
    'paper-sonata': () => import('./paper-sonata.js'),
    'blue-note-console': () => import('./blue-note-console.js'),
    'copper-reel': () => import('./copper-reel.js'),
    'orchid-matrix': () => import('./orchid-matrix.js'),
    'nms': () => import('./crimson.js'),
    'solar-eclipse': () => import('./orbit.js'),
    'euclid-horizon': () => import('./station.js'),
    'alien-paradise': () => import('./bloom.js'),
    'abyssal-void': () => import('./jade.js'),
    'dissonance': () => import('./amethyst.js'),
    'sentinel': () => import('./alloy.js'),
    'minimalist-light': () => import('./paper.js'),
    'minimalist-dark': () => import('./graphite.js'),
    'minimalist-warm': () => import('./sleeve.js'),
    'minimalist-obsidian': () => import('./midnight.js'),
};
const pending = new Map(), ready=new Map();
export function coreId(theme) {
    let resolved = theme;
    if (resolved === 'custom' || (typeof resolved === 'string' && resolved.startsWith('custom:'))) {
        resolved = getActiveCustomTheme()?.baseTheme || 'default';
    }
    return VALID_THEME_IDS.includes(resolved) ? resolved : normalizeThemeId(resolved);
}
export const cachedCore=theme=>ready.get(coreId(theme));
export function loadCore(theme){const id=coreId(theme);
    if (!pending.has(id)) {
        pending.set(id, loaders[id]().then(m=>{ready.set(id,m);return m;}).catch(error => { pending.delete(id); throw error; }));
    }
    return pending.get(id);
}
