// Explicit graph-domain controls. Neither a Web Audio rate nor Float32 samples
// establish physical DAC format. Rate requests are bounded and fail visibly.
export const MAX_PROCESSING_RATE = 384000;
export function processingRate(state, sourceRate) {
    const rate=Number(sourceRate);
    const factor=[2,4].includes(Number(state.oversamplingFactor))?Number(state.oversamplingFactor):1;
    if ((state.followSourceFrequency || factor>1) && Number.isInteger(rate) && rate>=8000 && rate<=MAX_PROCESSING_RATE) {
        const requested=rate*factor;
        // Do not silently change the selected multiplier at high source rates.
        return {rate:requested<=MAX_PROCESSING_RATE?requested:rate, limited:requested>MAX_PROCESSING_RATE};
    }
    return {rate:state.followSourceFrequency||factor>1?null:state.highRateGraph?96000:null,limited:false};
}
export function clearChannelStage(stage) {
    if(!stage)return;
    for(const node of stage.nodes)try{node.disconnect();}catch{}
    try{stage.destination.channelCount=stage.originalCount;}catch{}
}
// Speaker order for Web Audio 5.1: L R C LFE SL SR. No synthesized LFE;
// normalized center and difference surrounds cannot exceed full scale for
// in-range stereo samples. Matrix operates after existing gain/DSP stages.
export function connectChannelStage(ctx, input, {reverse=false, upmix=false, sourceChannels=2}={}) {
    const destination=ctx.destination, originalCount=destination.channelCount;
    const nodes=[];
    const stage={nodes,destination,originalCount,reverse:false,upmix:false,reason:''};
    const supportedStereo=!(Number(sourceChannels)>2);
    reverse=Boolean(reverse&&supportedStereo);
    upmix=Boolean(upmix&&supportedStereo);
    if(!supportedStereo){stage.reason='Stereo matrix is unavailable for multichannel sources';}
    if(upmix&&destination.maxChannelCount<6){upmix=false;stage.reason='5.1 requires an output exposing at least six channels';}
    if(upmix){try{if(destination.channelCount!==6)destination.channelCount=6;}catch{upmix=false;stage.reason='Output rejected six-channel configuration';}}
    if(!reverse&&!upmix){input.connect(destination);return stage;}
    try{
        const stereo=ctx.createGain();stereo.channelCount=2;stereo.channelCountMode='explicit';stereo.channelInterpretation='speakers';nodes.push(stereo);
        const split=ctx.createChannelSplitter(2),merge=ctx.createChannelMerger(upmix?6:2);nodes.push(split,merge);
        input.connect(stereo);stereo.connect(split);
        const L=reverse?1:0,R=reverse?0:1;
        split.connect(merge,L,0);split.connect(merge,R,1);
        function term(channel,out,gain){const g=ctx.createGain();nodes.push(g);g.gain.value=gain;split.connect(g,channel);g.connect(merge,0,out);}
        if(upmix){term(L,2,.5);term(R,2,.5);term(L,4,.35);term(R,4,-.35);term(R,5,.35);term(L,5,-.35);}
        merge.connect(destination);stage.reverse=reverse;stage.upmix=upmix;return stage;
    }catch(error){try{input.disconnect();}catch{}clearChannelStage(stage);input.connect(destination);return {...stage,nodes:[],reverse:false,upmix:false,reason:'Channel matrix could not be connected'};}
}
