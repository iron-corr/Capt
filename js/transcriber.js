let pipelinePromise = null;
let loadedPipeline = null;

async function decodeBlobTo16kMonoFloat32(blob) {
  const arrayBuffer = await blob.arrayBuffer();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const decodeCtx = new AudioCtx();
  let decoded;
  try {
    decoded = await decodeCtx.decodeAudioData(arrayBuffer.slice(0));
  } finally {
    await decodeCtx.close().catch(() => {});
  }

  const targetRate = 16000;
  const length = Math.max(1, Math.ceil(decoded.duration * targetRate));
  const offline = new OfflineAudioContext(1, length, targetRate);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start(0);
  const rendered = await offline.startRendering();
  return rendered.getChannelData(0);
}

async function getWhisperPipeline(onProgress = () => {}) {
  if (loadedPipeline) return loadedPipeline;
  if (!pipelinePromise) {
    pipelinePromise = (async () => {
      onProgress('Loading on-device speech engine…');
      const { pipeline, env } = await import(
        'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3'
      );
      env.allowLocalModels = false;

      const pipe = await pipeline(
        'automatic-speech-recognition',
        'onnx-community/whisper-tiny',
        {
          device: 'wasm',
          dtype: {
            encoder_model: 'fp32',
            decoder_model_merged: 'q4'
          },
          progress_callback: (info) => {
            if (!info) return;
            if (info.status === 'progress' && typeof info.progress === 'number') {
              const pct = Math.round(info.progress);
              onProgress(`Downloading speech model (one-time)… ${pct}%`);
            } else if (info.status === 'ready') {
              onProgress('Speech model ready — transcribing…');
            }
          }
        }
      );
      loadedPipeline = pipe;
      return pipe;
    })().catch((err) => {
      pipelinePromise = null;
      throw err;
    });
  }
  return pipelinePromise;
}

export async function transcribeAudioBlob(blob, onProgress = () => {}) {
  if (!blob || blob.size === 0) return '';

  const transcriber = await getWhisperPipeline(onProgress);
  onProgress('Transcribing audio on-device…');

  const pcm16k = await decodeBlobTo16kMonoFloat32(blob);

  // Let multilingual whisper-tiny auto-detect spoken language (EN/ES/PT/etc.)
  const output = await transcriber(pcm16k, {
    chunk_length_s: 30,
    stride_length_s: 5,
    task: 'transcribe'
  });
  return (output?.text || '').trim();
}
