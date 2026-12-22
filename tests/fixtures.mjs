export function basicWorkflow() {
  return {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'example.safetensors' } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: 'a quiet library', clip: ['1', 1] }, _meta: { title: '正向文本' } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry, low quality', clip: ['1', 1] }, _meta: { title: '负面文本' } },
    '4': { class_type: 'EmptyLatentImage', inputs: { width: 768, height: 1024, batch_size: 1 } },
    '5': { class_type: 'KSampler', inputs: { seed: 42, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0] } },
    '6': { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    '7': { class_type: 'SaveImage', inputs: { filename_prefix: 'unit', images: ['6', 0] } },
  };
}

export function linkedTextWorkflow() {
  const wf = {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'example.safetensors' } },
    '12': { class_type: 'PrimitiveStringMultiline', inputs: { value: 'a lonely lighthouse in a storm, highly detailed' } },
    '43': { class_type: 'PrimitiveStringMultiline', inputs: { value: 'soft cinematic finish' } },
    '44': { class_type: 'JoinStringMulti', inputs: { inputcount: 2, delimiter: ' ', string_1: ['12', 0], string_2: ['43', 0] } },
    '14': { class_type: 'CLIPTextEncode', inputs: { text: ['44', 0], clip: ['1', 1] } },
    '15': { class_type: 'CLIPTextEncode', inputs: { text: 'watermark, blur', clip: ['1', 1] } },
    '21': { class_type: 'KSamplerAdvanced', inputs: { add_noise: 'enable', noise_seed: 99, steps: 8, cfg: 1, sampler_name: 'er_sde', scheduler: 'beta', start_at_step: 5, end_at_step: 99, denoise: 1, model: ['1', 0], positive: ['14', 0], negative: ['15', 0], latent_image: ['4', 0] } },
    '30': { class_type: 'KSampler', inputs: { seed: 100, steps: 4, cfg: 1.5, sampler_name: 'euler_ancestral', scheduler: 'simple', denoise: 1, model: ['1', 0], positive: ['14', 0], negative: ['15', 0], latent_image: ['4', 0] } },
    '4': { class_type: 'EmptyLatentImage', inputs: { width: 832, height: 1216, batch_size: 1 } },
    '7': { class_type: 'SaveImage', inputs: { images: ['21', 0] } },
  };
  return wf;
}

export function selectorWorkflow() {
  return {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'example.safetensors' } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: 'a glass garden', clip: ['1', 1] } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: 'bad anatomy', clip: ['1', 1] } },
    '13': { class_type: 'ResolutionSelector', inputs: { aspect_ratio: '16:9 (Widescreen)', megapixels: 2, multiple: 16 } },
    '4': { class_type: 'EmptyFlux2LatentImage', inputs: { width: ['13', 0], height: ['13', 1], batch_size: 1 } },
    '5': { class_type: 'KSampler', inputs: { seed: 7, steps: 8, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1, model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0] } },
    '7': { class_type: 'SaveImage', inputs: { images: ['5', 0] } },
  };
}

export function videoWorkflow() {
  return {
    '1': { class_type: 'CLIPTextEncode', inputs: { text: 'ocean waves at dawn', clip: ['9', 1] } },
    '4': { class_type: 'EmptyHunyuanLatentVideo', inputs: { width: 640, height: 640, length: 97, batch_size: 1 } },
    '5': { class_type: 'KSampler', inputs: { noise_seed: 123, steps: 12, cfg: 3.5, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['9', 0], positive: ['1', 0], negative: ['2', 0], latent_image: ['4', 0] } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: 'static', clip: ['9', 1] } },
    '7': { class_type: 'SaveVideo', inputs: { filename_prefix: 'clip', format: 'mp4', codec: 'h264', images: ['5', 0] } },
  };
}

