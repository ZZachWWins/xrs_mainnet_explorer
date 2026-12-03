import {createArchiveRecorder} from '../../src/archive-recorder.mjs';

export default createArchiveRecorder();
// Netlify authenticates scheduled dispatch; this function has no public HTTP URL.
// The Blobs SDK receives this site's credentials from the platform runtime only.
export const config={schedule:'* * * * *'};
