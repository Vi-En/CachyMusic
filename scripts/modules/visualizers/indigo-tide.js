import plate from './ink-plates/indigo-tide.js';
import {makePrintRenderer} from './ink-renderer.js';
export const {drawCore,drawDockScene}=makePrintRenderer('indigo-tide',plate);
