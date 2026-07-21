import {
  loadModel,
  unloadModel,
  QWEN3_6_27B_MULTIMODAL_Q4_K_XL,
  MMPROJ_QWEN3_6_27B_MULTIMODAL_F16,
  QWEN3_5_4B_MULTIMODAL_Q4_K_M,
  MMPROJ_QWEN3_5_4B_MULTIMODAL_Q8_0,
  QWEN3_5_2B_MULTIMODAL_Q4_K_M,
  MMPROJ_QWEN3_5_2B_MULTIMODAL_Q8_0,
  QWEN3_5_0_8B_MULTIMODAL_Q4_K_M,
  MMPROJ_QWEN3_5_0_8B_MULTIMODAL_Q8_0,
  SMOLVLM2_500M_MULTIMODAL_Q8_0,
  MMPROJ_SMOLVLM2_500M_MULTIMODAL_Q8_0,
} from '@qvac/sdk';
import { makeDownloadRenderer, isOomError } from './util.js';

// Ordered largest → smallest so the OOM handler can suggest the next one down.
export const PRESETS = {
  'qwen-27b': {
    label: 'Qwen3.6-27B',
    download: '~18.5 GB',
    model: QWEN3_6_27B_MULTIMODAL_Q4_K_XL,
    mmproj: MMPROJ_QWEN3_6_27B_MULTIMODAL_F16,
  },
  'qwen-4b': {
    label: 'Qwen3.5-4B',
    download: '~3.1 GB',
    model: QWEN3_5_4B_MULTIMODAL_Q4_K_M,
    mmproj: MMPROJ_QWEN3_5_4B_MULTIMODAL_Q8_0,
  },
  'qwen-2b': {
    label: 'Qwen3.5-2B',
    download: '~1.6 GB',
    model: QWEN3_5_2B_MULTIMODAL_Q4_K_M,
    mmproj: MMPROJ_QWEN3_5_2B_MULTIMODAL_Q8_0,
  },
  'qwen-0.8b': {
    label: 'Qwen3.5-0.8B',
    download: '~0.6 GB',
    model: QWEN3_5_0_8B_MULTIMODAL_Q4_K_M,
    mmproj: MMPROJ_QWEN3_5_0_8B_MULTIMODAL_Q8_0,
  },
  'smolvlm-500m': {
    label: 'SmolVLM2-500M',
    download: '~0.5 GB',
    model: SMOLVLM2_500M_MULTIMODAL_Q8_0,
    mmproj: MMPROJ_SMOLVLM2_500M_MULTIMODAL_Q8_0,
  },
};

export const DEFAULT_PRESET = 'qwen-4b';

export function resolvePreset(name) {
  const preset = PRESETS[name];
  if (!preset) {
    const list = Object.entries(PRESETS)
      .map(([k, v]) => `  ${k.padEnd(14)} ${v.label} (${v.download})`)
      .join('\n');
    throw new Error(`unknown model "${name}". Available models:\n${list}`);
  }
  return preset;
}

export function smallerPreset(name) {
  const order = Object.keys(PRESETS);
  const i = order.indexOf(name);
  return i >= 0 && i + 1 < order.length ? order[i + 1] : null;
}

const CTX_SIZE = 16384;

// Lazy model holder shared across stages: transcribe needs vision (main GGUF +
// mmproj), organize only needs text. A vision-loaded model serves both, so in
// `run` mode we load once. Nothing is loaded until a stage actually asks.
export function createModelSession(presetName) {
  const preset = resolvePreset(presetName);
  let modelId = null;
  let hasVision = false;

  async function load({ vision }) {
    const renderer = makeDownloadRenderer(preset.label);
    console.log(`* loading ${preset.label} (first run downloads ${preset.download})`);
    try {
      const id = await loadModel({
        modelSrc: preset.model,
        modelConfig: {
          ctx_size: CTX_SIZE,
          ...(vision ? { projectionModelSrc: preset.mmproj } : {}),
        },
        onProgress: renderer.onProgress,
      });
      renderer.finish();
      console.log(`* ${preset.label} ready`);
      return id;
    } catch (err) {
      renderer.finish();
      if (isOomError(err)) {
        const smaller = smallerPreset(presetName);
        const hint = smaller
          ? ` The model may not fit in memory — try a smaller one: --model ${smaller}`
          : ' The model may not fit in memory, and no smaller preset exists.';
        err.message += hint;
      }
      throw err;
    }
  }

  return {
    preset,
    async vision() {
      if (modelId && hasVision) return modelId;
      // Unloading the last model auto-closes the SDK's RPC connection, so a
      // text→vision swap is not safely expressible — and no CLI flow needs
      // it: transcribe (vision) always runs before organize (text).
      if (modelId) throw new Error('internal: vision model requested after a text-only load');
      modelId = await load({ vision: true });
      hasVision = true;
      return modelId;
    },
    async text() {
      if (modelId) return modelId;
      modelId = await load({ vision: false });
      hasVision = false;
      return modelId;
    },
    async release() {
      if (!modelId) return;
      const id = modelId;
      modelId = null;
      await unloadModel({ modelId: id });
    },
  };
}
