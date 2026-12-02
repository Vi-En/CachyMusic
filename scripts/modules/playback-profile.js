// Explicit presets, not a hidden second set of DSP state. Never raise volume.
import {hasDigitalOverdrive,hasUserShapingDsp} from './audio-policies.js';
export const REFERENCE_OFF=Object.freeze(['isLimiter','isAmpBoost','isBassBoost','isVocalBoost','isTrebleBoost','isCrossfeed','isAmbiophonics','isSubsonic','isReverseStereo','isStereoUpmix','isAgpEnabled','isSurroundWidener','isPhaseInvert','isMonoMix','isReplayGain','isUltrasonic']);
export function playbackProfilePatch(state,profile){
    if(!['reference','studio','efficient'].includes(profile))throw Error('Unknown audio profile');
    if(profile==='studio')return {mathPrecision:'64',isPrecision64:true,ditherMode:'off',highRateGraph:false,oversamplingFactor:1,followSourceFrequency:false,bufferLatencyTarget:'playback'};
    if(hasDigitalOverdrive(state))throw Error('Lower app volume to 100% or less before applying this preset.');
    return {...Object.fromEntries(REFERENCE_OFF.map(key=>[key,false])),mathPrecision:'native',isPrecision64:false,isPeqBypassed:true,stereoBalance:0,dynamics:{...state.dynamics,enabled:false,preamp:0},ditherMode:'off',highRateGraph:false,oversamplingFactor:1,followSourceFrequency:false,bufferLatencyTarget:'playback'};
}
export function describePlaybackProfile(state,route){
    if(state.isNativePlaybackActive?.())return 'Android native media route; Web Audio presets are not applied.';
    if(state.mathPrecision==='native'&&!hasUserShapingDsp(state))return route==='direct'?'Reference app bypass active; hardware output unverified.':'Reference settings; route not confirmed.';
    return state.mathPrecision==='64'?'Studio precision configured; enabled effects are shown separately.':'Custom processing settings.';
}
