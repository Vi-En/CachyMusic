// Pure DSP control policies; no DOM, audio nodes, or global state.
export const EQ_CENTERS=[31,63,125,250,500,1000,2000,4000,8000,16000,24000];
export function activeEqGains(s){return s.isPeqBypassed?[]:(s.peqGains||[]).filter((_,i)=>EQ_CENTERS[i]<=(s.audioContext?.sampleRate||48000)*.45);}


const softClipCurveCache = new Map();
const linearCurveCache = new Map();

export function createSoftClipCurve(samples = 2048) {
    const cached = softClipCurveCache.get(samples);
    if (cached) return cached;
    const curve = new Float32Array(samples);
    // Smooth sample-domain compression above 0.891; not a DAC or true-peak guarantee.
    const ceiling = 0.891;
    for (let i = 0; i < samples; i++) {
        // Normalized input range from -1 to +1
        const x = (i * 2) / (samples - 1) - 1;
        if (x < -ceiling) {
            curve[i] = -ceiling - (1.0 - ceiling) * Math.tanh((-x - ceiling) / (1.0 - ceiling));
        } else if (x > ceiling) {
            curve[i] = ceiling + (1.0 - ceiling) * Math.tanh((x - ceiling) / (1.0 - ceiling));
        } else {
            curve[i] = x;
        }
    }
    if (softClipCurveCache.size < 4) softClipCurveCache.set(samples, curve);
    return curve;
}

export function createLinearCurve(samples = 2048) {
    const cached = linearCurveCache.get(samples);
    if (cached) return cached;
    const curve = new Float32Array(samples);
    for (let i = 0; i < samples; i++) {
        curve[i] = (i * 2) / (samples - 1) - 1;
    }
    if (linearCurveCache.size < 4) linearCurveCache.set(samples, curve);
    return curve;
}

// Risk indicator only; the limiter is explicitly user-controlled.
// Filter overshoot and combined boosts can exceed full scale even when each
// individual control appears modest. Flat bypass stays unprocessed.
export function requiresPeakProtection(s) {
    return Boolean(s.dynamics?.enabled || s.dynamics?.preamp>0 || hasDigitalOverdrive(s) || s.isAmpBoost || s.isBassBoost || s.isVocalBoost || s.isTrebleBoost ||
        s.isCrossfeed || s.isAmbiophonics || s.isSurroundWidener || s.isSubsonic || s.isUltrasonic ||
        activeEqGains(s).some(g=>Math.abs(g)>.001) ||
        (s.isReplayGain && computeReplayGainMultiplier(s)>1));
}
export function effectiveLimiterEnabled(s) { return Boolean(s.isLimiter); }

export function computeLimiterProfile(s) {
    if (!effectiveLimiterEnabled(s)) {
        return {
            threshold: 0,
            knee: 0,
            ratio: 1.0,
            attack: 0.0018,
            release: 0.090,
            isBypassed: true
        };
    }

    let threshold = -1.5; // dBFS
    let knee = 2.8;       // dB
    let ratio = 20.0;     // ratio (Brickwall)
    let attack = 0.0018;  // seconds (1.8ms)
    let release = 0.090;  // seconds (90ms)

    if (s.isBassBoost) {
        threshold -= 1.2;
        knee += 1.5;
        release = Math.max(release, 0.125);
    }

    if (s.isAmpBoost) {
        threshold -= 2.0;
        knee += 1.5;
        attack = 0.0015;
        release = Math.max(release, 0.100);
    }

    if (hasDigitalOverdrive(s)) {
        const overdrive = (Math.min(1.5,s.currentVolumeValue) - 1.0) / 0.5;
        threshold -= overdrive * 2.0;
        knee += overdrive * 1.5;
        attack = Math.min(attack, 0.0012);
        release = Math.max(release, 0.110);
    }

    if (s.isVocalBoost) {
        threshold -= 0.8;
        knee += 0.8;
    }

    if (s.isTrebleBoost) {
        threshold -= 0.6;
        attack = Math.min(attack, 0.0012);
    }

    threshold = Math.max(-8.0, Math.min(-1.2, threshold));
    knee = Math.min(8.0, knee);

    return {
        threshold,
        knee,
        ratio,
        attack,
        release,
        isBypassed: false
    };
}

export function hasDigitalOverdrive(s) {
    // Mixer percentages are never digital gain, including while availability is pending.
    return Number.isFinite(s.currentVolumeValue) && s.currentVolumeValue > 1 && !s.isHardwareGain;
}

export function appAttenuation(s) {
    const value=s.isHardwareGain?s.hardwareAppGain:s.currentVolumeValue;
    return Number.isFinite(value)?Math.max(0,Math.min(1,value)):0;
}

export function getEffectiveAmplification(s) {
    let ampDb = s.isAmpBoost ? (s.dynamics?.ampGain ?? 3.6) : 0;
    if (hasDigitalOverdrive(s)) {
        const overdrive = (Math.min(1.5,s.currentVolumeValue) - 1.0) / 0.5;
        ampDb += overdrive * 3.0;
    }
    return Math.pow(10, ampDb / 20);
}

export function getPreAmpGainValue(s) {
    let maxBoost = 0;
    if (!s.isPeqBypassed) {
        if (s.isBassBoost) maxBoost = Math.max(maxBoost, s.dynamics?.bassGain ?? 3.8);
        if (s.isTrebleBoost) maxBoost = Math.max(maxBoost, s.dynamics?.trebleGain ?? 3);
        if (s.isVocalBoost) maxBoost = Math.max(maxBoost, s.dynamics?.vocalGain ?? 2.8);
        if (s.peqGains && s.peqGains.length) {
            for (const g of activeEqGains(s)) {
                if (Number.isFinite(g) && g > maxBoost) maxBoost = Math.min(20,g);
            }
        }
    } else {
        if (s.isBassBoost) maxBoost = Math.max(maxBoost, s.dynamics?.bassGain ?? 3.8);
        if (s.isTrebleBoost) maxBoost = Math.max(maxBoost, s.dynamics?.trebleGain ?? 3);
        if (s.isVocalBoost) maxBoost = Math.max(maxBoost, s.dynamics?.vocalGain ?? 2.8);
    }
    // With limiter off, reserve conservative static gain for cascaded boosts.
    // Not a true-peak guarantee; user preamp and spatial effects can still clip.
    const positive = v => Number.isFinite(v)?Math.max(0,Math.min(20,v)):0;
    const budget = activeEqGains(s).reduce((a,g)=>a+positive(g),0)
      + (s.isBassBoost?positive(s.dynamics?.bassGain??3.8):0)
      + (s.isVocalBoost?positive(s.dynamics?.vocalGain??2.8):0)
      + (s.isTrebleBoost?positive(s.dynamics?.trebleGain??3):0);
    const trimDb = s.isLimiter ? -(maxBoost * .70) : -budget;
    return Math.pow(10, (trimDb + (s.dynamics?.preamp || 0)) / 20);
}

export function computeReplayGainMultiplier(s) {
    const curTrack = s.currentTrack || s.allTracks?.[s.currentTrackIndex];
    let rg = 1.0;
    if (s.isReplayGain && curTrack && Number.isFinite(curTrack.replayGain)) {
        // Malformed tags must not produce nonfinite or unbounded gain. Positive
        // gain without a reliable peak is deliberately conservative (no boost).
        const db=curTrack.replayGain, peak=curTrack.replayPeak;
        if(db < -60 || db > 24)return 1;
        rg=Math.min(4,Math.pow(10,db/20));
        if(Number.isFinite(peak)&&peak>0&&peak<=64){
            rg=Math.min(rg,0.965/peak);
        }else if(rg>1){rg=1;}
    }
    return rg;
}

export function hasUserShapingDsp(s, includeChannelStage=true) {
    const hasPeq = activeEqGains(s).some(g=>Math.abs(g)>.001);
    const hasTone = s.isBassBoost || s.isVocalBoost || s.isTrebleBoost;
    const hasStage = s.isAmpBoost || s.isLimiter || s.isCrossfeed || s.isAmbiophonics
        || s.isSurroundWidener || s.isPhaseInvert || s.isMonoMix || (includeChannelStage && (s.isReverseStereo || s.isStereoUpmix)) || s.isUltrasonic
        || s.isReplayGain || s.isSubsonic || s.isAgpEnabled || s.ditherMode!=='off' || (Math.abs(s.stereoBalance) > 0.005) || hasDigitalOverdrive(s);
    return hasPeq || hasTone || hasStage || Boolean(s.dynamics?.enabled || s.dynamics?.preamp);
}
