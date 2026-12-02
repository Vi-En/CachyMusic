// Public metadata API. Keep binary parsing off the playback startup path.
export { normalizeGenre } from './genre-normalization.js';

export async function parseAudioFileMetadata(file) {
    const { parseAudioFileMetadata: parse } = await import('./tag-parser-impl.js');
    return parse(file);
}
