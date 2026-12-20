/* ascii-gpu.js — Single-pass WebGL2 GPU Glyph-Atlas ASCII post-processor (preserves preset depth, geometry & color gradations; 0 CPU readback) */

const FALLBACK_CHARSET = ' .,:;-~=+*#%@';

const VERTEX_SRC = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  v_uv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_source;
uniform sampler2D u_atlas;
uniform sampler2D u_banner;

uniform vec2 u_res;
uniform vec2 u_grid;
uniform float u_charCount;

uniform vec3 u_bg;
uniform float u_backdropAlpha;
uniform vec3 u_accent;
uniform vec3 u_secondary;
uniform float u_colorMix;
uniform float u_blackFloor;
uniform float u_contrast;
uniform float u_gamma;
uniform float u_highlightKnee;
uniform float u_contours;
uniform float u_contourGain;

uniform float u_bass;
uniform float u_mid;
uniform float u_high;
uniform float u_beat;
uniform float u_energy;
uniform vec4 u_react; // x: kickZoom, y: swellStrength, z: bassSwayY, w: calmBreath
uniform float u_beatBoost;
uniform float u_sparkle;
uniform float u_bannerAlpha;

vec3 rgb2hsv(vec3 c) {
  float maxC = max(c.r, max(c.g, c.b));
  float minC = min(c.r, min(c.g, c.b));
  float d = maxC - minC;
  float s = maxC > 0.0001 ? d / maxC : 0.0;
  float h = 0.0;
  if (d > 0.0001) {
    if (maxC == c.r) {
      h = mod((c.g - c.b) / d, 6.0);
    } else if (maxC == c.g) {
      h = (c.b - c.r) / d + 2.0;
    } else {
      h = (c.r - c.g) / d + 4.0;
    }
    if (h < 0.0) h += 6.0;
  }
  return vec3(h, s, maxC);
}

vec3 hsv2rgb(vec3 hsv) {
  float c = hsv.z * hsv.y;
  float x = c * (1.0 - abs(mod(hsv.x, 2.0) - 1.0));
  float m = hsv.z - c;
  vec3 rgb;
  if (hsv.x < 1.0) rgb = vec3(c, x, 0.0);
  else if (hsv.x < 2.0) rgb = vec3(x, c, 0.0);
  else if (hsv.x < 3.0) rgb = vec3(0.0, c, x);
  else if (hsv.x < 4.0) rgb = vec3(0.0, x, c);
  else if (hsv.x < 5.0) rgb = vec3(x, 0.0, c);
  else rgb = vec3(c, 0.0, x);
  return rgb + vec3(m);
}

vec2 applyAudioUV(vec2 uv) {
  // Smooth, hypnotic low-end breathing driven strictly by sub-bass & kick envelopes (zero jitter)
  float bassBreathe = clamp(u_beat * 0.58 + u_bass * 0.52, 0.0, 1.05);
  float swellDrive = u_react.y * u_bass * 0.022;
  float zoom = 1.0 - clamp(u_react.x * bassBreathe + swellDrive, 0.0, 0.036);
  vec2 centered = uv - 0.5;
  vec2 p = centered * zoom + 0.5;
  p.y += u_react.z * (u_bass * 0.72 + u_beat * 0.28);
  return clamp(p, vec2(0.002), vec2(0.998));
}

float luma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

// Single-pass L1-cached 5-point trimmed-mean frame luminance probe (0 extra passes, 0 FBOs, 0 CPU readback).
// Dropping the brightest probe prevents a single bright line from falsely dimming dark presets,
// while reliably catching full-screen haze/washouts or momentary bright surges.
float probeTrimmedMeanLuma() {
  float l0 = luma(texture(u_source, vec2(0.24, 0.24)).rgb);
  float l1 = luma(texture(u_source, vec2(0.76, 0.24)).rgb);
  float l2 = luma(texture(u_source, vec2(0.50, 0.50)).rgb);
  float l3 = luma(texture(u_source, vec2(0.24, 0.76)).rgb);
  float l4 = luma(texture(u_source, vec2(0.76, 0.76)).rgb);
  float maxL = max(max(max(l0, l1), max(l2, l3)), l4);
  return (l0 + l1 + l2 + l3 + l4 - maxL) * 0.25;
}

void main() {
  vec2 cellPos = v_uv * u_grid;
  vec2 cellIdx = floor(cellPos);
  vec2 localUV = fract(cellPos);
  vec2 cellCenterUV = (cellIdx + 0.5) / u_grid;
  vec2 srcUV = applyAudioUV(cellCenterUV);

  vec3 srcCol = texture(u_source, srcUV).rgb;
  float lum = luma(srcCol);

  // Adaptive anti-washout & flash ceiling inside single pass
  float bgProbe = probeTrimmedMeanLuma();
  float washExcess = max(0.0, bgProbe - 0.26);
  float effBlackFloor = clamp(u_blackFloor + washExcess * 0.48, u_blackFloor, 0.34);
  float washDamp = 1.0 / (1.0 + washExcess * 1.35);

  // Embedded ASCII track title banner mask (Desktop + Mobile, zero cost when inactive)
  float tAlpha = 0.0;
  if (u_bannerAlpha > 0.005) {
    tAlpha = texture(u_banner, cellCenterUV).a * u_bannerAlpha;
  }

  float charIdx = 0.0;
  vec3 glyphCol = u_accent;

  if (tAlpha > 0.14) {
    float boosted = clamp(max(pow(max(lum, 0.0), 0.85), 0.58 + 0.42 * tAlpha), 0.0, 0.999);
    float minIdx = max(1.0, floor(u_charCount * 0.52));
    charIdx = clamp(floor(boosted * u_charCount), minIdx, u_charCount - 1.0);
    glyphCol = mix(u_accent, srcCol, 0.18) * 0.96;
  } else {
    float val = 0.0;
    if (u_contours > 0.5) {
      vec2 texel = 1.0 / max(u_grid, vec2(1.0));
      float rLum = luma(texture(u_source, applyAudioUV(cellCenterUV + vec2(texel.x, 0.0))).rgb);
      float dLum = luma(texture(u_source, applyAudioUV(cellCenterUV - vec2(0.0, texel.y))).rgb);
      float grad = abs(lum - rLum) + abs(lum - dLum);
      float rawC = max(0.0, grad * u_contourGain + max(0.0, lum - effBlackFloor) * 0.20) * washDamp;
      val = clamp(rawC / (1.0 + u_highlightKnee * rawC), 0.0, 0.999);
    } else {
      float invSpan = 1.0 / max(0.35, 1.0 - effBlackFloor);
      float floored = max(0.0, (lum - effBlackFloor) * invSpan);
      if (floored > 0.001) {
        // Warm, bounded bass-driven density breathing (Reinhard knee + washDamp prevent flashes/strobes)
        float beatDensity = 1.0 + min(0.24, u_beat * u_beatBoost + u_bass * 0.065);
        float lifted = pow(floored, u_gamma) * u_contrast * beatDensity * washDamp;
        // True Reinhard soft-knee compression prevents bright veils and sudden peak jumps
        val = clamp(lifted / (1.0 + u_highlightKnee * lifted), 0.0, 0.999);
      }
    }

    charIdx = clamp(floor(val * u_charCount), 0.0, u_charCount - 1.0);

    // Space character (index 0) => crisp pure #000000 backdrop with zero glyph bleed
    if (charIdx < 0.5) {
      fragColor = vec4(u_bg * u_backdropAlpha, u_backdropAlpha);
      return;
    }

    // Preserve each preset's authentic color gradations & 3D shading depth,
    // with gentle harmonic blending toward the station's primary + secondary accent.
    vec3 srcHsv = rgb2hsv(srcCol);
    float secWave = clamp(0.5 + 0.4 * sin(srcHsv.x * 1.0472 + cellCenterUV.x * 1.8), 0.0, 1.0);
    vec3 targetCol = mix(u_accent, u_secondary, secWave * 0.55);
    vec3 targetHsv = rgb2hsv(targetCol);

    float themeWeight = clamp(1.0 - u_colorMix, 0.0, 0.65);
    float outH = targetHsv.x;
    float outS = clamp(targetHsv.y * (0.52 + 0.34 * themeWeight), 0.0, 1.0);

    if (srcHsv.y >= 0.10) {
      float dh = targetHsv.x - srcHsv.x;
      if (dh > 3.0) dh -= 6.0;
      else if (dh < -3.0) dh += 6.0;
      // Gentle harmonic nudge keeps native preset colors vivid & distinct across presets
      float pull = themeWeight * 0.65;
      outH = mod(srcHsv.x + dh * pull + 6.0, 6.0);
      outS = clamp(mix(srcHsv.y, max(srcHsv.y, targetHsv.y * 0.84), themeWeight * 0.55), 0.14, 1.0);
    }

    // Soft-knee luminance ceiling (raw src white cannot bypass highlight compression; zero strobe lift)
    float swellLift = u_react.y * u_bass * 0.08;
    float calmBreath = u_react.w * (u_bass * 0.78 + u_energy * 0.22) * 0.65;
    float beatLift = min(0.20, u_beat * (0.07 + u_beatBoost * 0.28) + u_bass * 0.065 + swellLift + calmBreath);
    float srcSoft = (srcHsv.z * washDamp) / (1.0 + 0.55 * srcHsv.z);
    float baseV = mix(pow(val, 0.90), srcSoft, 0.32);
    float rawV = baseV * (0.82 + beatLift);
    float outV = clamp(rawV / (1.0 + 0.24 * rawV), 0.08, 0.84);

    glyphCol = hsv2rgb(vec3(outH, outS, outV));
  }

  // Sample pre-rendered monospace glyph atlas
  float atlasU = (charIdx + clamp(localUV.x, 0.02, 0.98)) / max(1.0, u_charCount);
  float atlasV = clamp(localUV.y, 0.02, 0.98);
  float glyphMask = texture(u_atlas, vec2(atlasU, atlasV)).a;

  // Premultiplied alpha compositing over hybrid glow or pure black backdrop
  float outA = clamp(u_backdropAlpha + glyphMask * (1.0 - u_backdropAlpha), 0.0, 1.0);
  vec3 outCol = mix(u_bg * u_backdropAlpha, glyphCol, glyphMask);
  fragColor = vec4(clamp(outCol, 0.0, 1.0), outA);
}
`;

export function createAsciiRenderer(asciiEl) {
  const atlasCanvas = document.createElement('canvas');
  const atlasCtx = atlasCanvas.getContext('2d');

  // Small fallback sampling canvas ONLY used when WebGL2 is unavailable
  const fallbackSampleCanvas = document.createElement('canvas');
  let fallbackSampleCtx = null;

  let gl = null;
  let ctx2d = null;
  let program = null;
  let vao = null;
  let uniforms = null;
  let sourceTex = null;
  let atlasTex = null;
  let bannerTex = null;
  let contextLost = false;
  let useGpu = false;
  let listenersBound = false;

  let cachedAtlasKey = '';
  let verifiedChars = FALLBACK_CHARSET;
  let cachedCharW = 8;
  let cachedCellH = 14;
  let cachedBannerKey = '';

  function compileShader(type, src) {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[ascii-gpu] GLSL compile error:', gl.getShaderInfoLog(sh));
      }
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function createTexture(linear = true) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const filt = linear ? gl.LINEAR : gl.NEAREST;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filt);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  function initDummyBannerTex() {
    gl.bindTexture(gl.TEXTURE_2D, bannerTex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([0, 0, 0, 0]),
    );
  }

  function bindContextListenersOnce() {
    if (listenersBound || !asciiEl) return;
    listenersBound = true;
    asciiEl.addEventListener(
      'webglcontextlost',
      (ev) => {
        ev.preventDefault();
        contextLost = true;
      },
      false,
    );
    asciiEl.addEventListener(
      'webglcontextrestored',
      () => {
        contextLost = false;
        cachedAtlasKey = '';
        cachedBannerKey = '';
        initWebGL();
      },
      false,
    );
  }

  function initWebGL() {
    useGpu = false;
    if (!asciiEl) return false;
    try {
      gl = asciiEl.getContext('webgl2', {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: true,
        preserveDrawingBuffer: false,
        powerPreference: 'default',
      });
    } catch (_) {
      gl = null;
    }
    if (!gl || gl.isContextLost()) return false;

    const vs = compileShader(gl.VERTEX_SHADER, VERTEX_SRC);
    const fs = compileShader(gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      gl = null;
      return false;
    }

    program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[ascii-gpu] GLSL link error:', gl.getProgramInfoLog(program));
      }
      gl.deleteProgram(program);
      program = null;
      gl = null;
      return false;
    }

    vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);

    sourceTex = createTexture(true);
    atlasTex = createTexture(true);
    bannerTex = createTexture(false);
    initDummyBannerTex();

    uniforms = {
      u_source: gl.getUniformLocation(program, 'u_source'),
      u_atlas: gl.getUniformLocation(program, 'u_atlas'),
      u_banner: gl.getUniformLocation(program, 'u_banner'),
      u_res: gl.getUniformLocation(program, 'u_res'),
      u_grid: gl.getUniformLocation(program, 'u_grid'),
      u_charCount: gl.getUniformLocation(program, 'u_charCount'),
      u_bg: gl.getUniformLocation(program, 'u_bg'),
      u_backdropAlpha: gl.getUniformLocation(program, 'u_backdropAlpha'),
      u_accent: gl.getUniformLocation(program, 'u_accent'),
      u_secondary: gl.getUniformLocation(program, 'u_secondary'),
      u_colorMix: gl.getUniformLocation(program, 'u_colorMix'),
      u_blackFloor: gl.getUniformLocation(program, 'u_blackFloor'),
      u_contrast: gl.getUniformLocation(program, 'u_contrast'),
      u_gamma: gl.getUniformLocation(program, 'u_gamma'),
      u_highlightKnee: gl.getUniformLocation(program, 'u_highlightKnee'),
      u_contours: gl.getUniformLocation(program, 'u_contours'),
      u_contourGain: gl.getUniformLocation(program, 'u_contourGain'),
      u_bass: gl.getUniformLocation(program, 'u_bass'),
      u_mid: gl.getUniformLocation(program, 'u_mid'),
      u_high: gl.getUniformLocation(program, 'u_high'),
      u_beat: gl.getUniformLocation(program, 'u_beat'),
      u_energy: gl.getUniformLocation(program, 'u_energy'),
      u_react: gl.getUniformLocation(program, 'u_react'),
      u_beatBoost: gl.getUniformLocation(program, 'u_beatBoost'),
      u_sparkle: gl.getUniformLocation(program, 'u_sparkle'),
      u_bannerAlpha: gl.getUniformLocation(program, 'u_bannerAlpha'),
    };

    bindContextListenersOnce();
    useGpu = true;
    return true;
  }

  if (!initWebGL() && asciiEl) {
    ctx2d = asciiEl.getContext('2d');
    fallbackSampleCtx = fallbackSampleCanvas.getContext('2d', { willReadFrequently: true });
    useGpu = false;
  }

  function ensureGlyphAtlas(rawCharset, fontSize, fontFamily) {
    const safeRaw = rawCharset && rawCharset.length > 0 ? rawCharset : FALLBACK_CHARSET;
    const roundedSize = Math.round(fontSize * 4) / 4;
    const key = `${roundedSize}|${fontFamily}|${safeRaw}`;
    if (key === cachedAtlasKey) {
      return { chars: verifiedChars, charW: cachedCharW, cellH: cachedCellH };
    }
    cachedAtlasKey = key;

    if (!atlasCtx) {
      verifiedChars = FALLBACK_CHARSET;
      cachedCharW = Math.max(4, roundedSize * 0.6);
      cachedCellH = Math.max(6, roundedSize * 1.06);
      return { chars: verifiedChars, charW: cachedCharW, cellH: cachedCellH };
    }

    // Measure monospace width and verify uniform glyphs (+-14% of 'M')
    atlasCtx.font = `${roundedSize}px ${fontFamily}`;
    const mW = atlasCtx.measureText('MMMMMMMMMM').width / 10;
    const charW = Math.max(3, mW > 0 ? mW : roundedSize * 0.6);
    const cellH = Math.max(5, roundedSize * 1.06);

    const glyphs = Array.from(safeRaw);
    const verified = [];
    for (let i = 0; i < glyphs.length; i++) {
      const ch = glyphs[i];
      if (ch === ' ') {
        verified.push(ch);
        continue;
      }
      const w = atlasCtx.measureText(ch).width;
      if (w > 0 && Math.abs(w - charW) <= charW * 0.14) {
        verified.push(ch);
      }
    }
    // Always keep space as index 0 so black cells remain cleanly empty
    if (verified.length < 4) {
      verifiedChars = FALLBACK_CHARSET;
    } else {
      verifiedChars = verified[0] === ' ' ? verified.join('') : ` ${verified.join('')}`;
    }
    cachedCharW = charW;
    cachedCellH = cellH;

    // Pre-render supersampled glyph strip texture (2x crispness)
    if (useGpu && gl && !contextLost && !gl.isContextLost()) {
      const superScale = 2;
      const tileW = Math.max(12, Math.ceil(charW * superScale));
      const tileH = Math.max(16, Math.ceil(cellH * superScale));
      const charArr = Array.from(verifiedChars);
      atlasCanvas.width = tileW * charArr.length;
      atlasCanvas.height = tileH;

      atlasCtx.setTransform(1, 0, 0, 1, 0, 0);
      atlasCtx.clearRect(0, 0, atlasCanvas.width, atlasCanvas.height);
      atlasCtx.font = `600 ${roundedSize * superScale}px ${fontFamily}`;
      atlasCtx.fillStyle = '#ffffff';
      atlasCtx.textAlign = 'center';
      atlasCtx.textBaseline = 'middle';

      for (let i = 0; i < charArr.length; i++) {
        const ch = charArr[i];
        if (ch === ' ') continue;
        atlasCtx.fillText(ch, (i + 0.5) * tileW, tileH * 0.52);
      }

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, atlasTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlasCanvas);
    }

    return { chars: verifiedChars, charW: cachedCharW, cellH: cachedCellH };
  }

  function uploadBannerIfNeeded(bannerCanvasEl, bannerKey) {
    if (!useGpu || !gl || contextLost || gl.isContextLost()) return;
    if (!bannerCanvasEl || !bannerKey) {
      if (cachedBannerKey !== '') {
        cachedBannerKey = '';
        gl.activeTexture(gl.TEXTURE2);
        initDummyBannerTex();
      }
      return;
    }
    if (bannerKey === cachedBannerKey) return;
    cachedBannerKey = bannerKey;
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, bannerTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bannerCanvasEl);
  }

  function resize(pixelW, pixelH) {
    if (!asciiEl) return;
    const w = Math.max(1, Math.round(pixelW));
    const h = Math.max(1, Math.round(pixelH));
    if (asciiEl.width !== w || asciiEl.height !== h) {
      asciiEl.width = w;
      asciiEl.height = h;
    }
    if (useGpu && gl && !contextLost && !gl.isContextLost()) {
      gl.viewport(0, 0, w, h);
    }
  }

  function clear() {
    if (!asciiEl) return;
    if (useGpu && gl && !contextLost && !gl.isContextLost()) {
      gl.viewport(0, 0, asciiEl.width, asciiEl.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    } else if (ctx2d) {
      ctx2d.save();
      ctx2d.setTransform(1, 0, 0, 1, 0, 0);
      ctx2d.clearRect(0, 0, asciiEl.width, asciiEl.height);
      ctx2d.restore();
    }
  }

  // Ultra-lightweight 2D fallback (only used if browser lacks WebGL2 completely)
  function renderFallback2D({
    sourceCanvas,
    viewW,
    viewH,
    cols,
    rows,
    cellH,
    fontSize,
    fontFamily,
    chars,
    bgColor,
    bgRGB,
    themeColor,
    backdropAlpha,
    blackFloor,
    gamma,
    contrast,
    highlightKnee,
  }) {
    if (!ctx2d || !fallbackSampleCtx || !sourceCanvas) return;
    if (fallbackSampleCanvas.width !== cols || fallbackSampleCanvas.height !== rows) {
      fallbackSampleCanvas.width = cols;
      fallbackSampleCanvas.height = rows;
    }
    fallbackSampleCtx.drawImage(sourceCanvas, 0, 0, sourceCanvas.width, sourceCanvas.height, 0, 0, cols, rows);
    const data = fallbackSampleCtx.getImageData(0, 0, cols, rows).data;

    ctx2d.setTransform(asciiEl.width / viewW, 0, 0, asciiEl.height / viewH, 0, 0);
    if (backdropAlpha < 0.995) {
      ctx2d.clearRect(0, 0, viewW, viewH);
      ctx2d.fillStyle = `rgba(${bgRGB[0]},${bgRGB[1]},${bgRGB[2]},${backdropAlpha.toFixed(3)})`;
      ctx2d.fillRect(0, 0, viewW, viewH);
    } else {
      ctx2d.fillStyle = bgColor;
      ctx2d.fillRect(0, 0, viewW, viewH);
    }

    ctx2d.font = `${fontSize}px ${fontFamily}`;
    ctx2d.textBaseline = 'top';
    ctx2d.fillStyle = themeColor;

    const charLen = chars.length;
    const invSpan = 1 / Math.max(0.35, 1 - blackFloor);
    for (let y = 0; y < rows; y++) {
      let line = '';
      const rowOff = y * cols;
      for (let x = 0; x < cols; x++) {
        const p = (rowOff + x) * 4;
        const lum = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) / 255;
        const floored = Math.max(0, (lum - blackFloor) * invSpan);
        if (floored <= 0.001) {
          line += ' ';
        } else {
          const lifted = Math.pow(floored, gamma) * contrast;
          const val = Math.min(0.999, lifted / (1 + highlightKnee * lifted));
          line += chars[Math.min(charLen - 1, Math.floor(val * charLen))];
        }
      }
      ctx2d.fillText(line, 0, y * cellH);
    }
  }

  function render({
    sourceCanvas,
    viewW,
    viewH,
    fontSize,
    fontFamily,
    rawCharset,
    bgColor,
    bgRGB,
    themeColor,
    themeRGB,
    secondaryRGB,
    backdropAlpha,
    colorMix,
    blackFloor,
    contrast,
    gamma,
    highlightKnee,
    contours,
    contourGain,
    bass,
    mid,
    high,
    beat,
    energy,
    react,
    beatBoost,
    sparkleStrength,
    bannerCanvas,
    bannerKey,
    bannerAlpha,
  }) {
    if (!asciiEl || !sourceCanvas) return null;

    const { chars, charW, cellH } = ensureGlyphAtlas(rawCharset, fontSize, fontFamily);
    const cols = Math.max(8, Math.ceil(viewW / charW));
    const rows = Math.max(6, Math.ceil(viewH / cellH));

    if (useGpu && gl && program && !contextLost && !gl.isContextLost()) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, sourceTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceCanvas);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, atlasTex);

      if (bannerAlpha > 0.005 && bannerCanvas && bannerKey) {
        uploadBannerIfNeeded(bannerCanvas, bannerKey);
      }
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, bannerTex);

      gl.viewport(0, 0, asciiEl.width, asciiEl.height);
      gl.useProgram(program);
      gl.bindVertexArray(vao);

      const u = uniforms;
      gl.uniform1i(u.u_source, 0);
      gl.uniform1i(u.u_atlas, 1);
      gl.uniform1i(u.u_banner, 2);
      gl.uniform2f(u.u_res, asciiEl.width, asciiEl.height);
      gl.uniform2f(u.u_grid, cols, rows);
      gl.uniform1f(u.u_charCount, chars.length);

      gl.uniform3f(u.u_bg, (bgRGB[0] || 0) / 255, (bgRGB[1] || 0) / 255, (bgRGB[2] || 0) / 255);
      gl.uniform1f(u.u_backdropAlpha, backdropAlpha);
      gl.uniform3f(u.u_accent, (themeRGB[0] || 255) / 255, (themeRGB[1] || 42) / 255, (themeRGB[2] || 42) / 255);
      gl.uniform3f(
        u.u_secondary,
        (secondaryRGB[0] || 255) / 255,
        (secondaryRGB[1] || 255) / 255,
        (secondaryRGB[2] || 255) / 255,
      );
      gl.uniform1f(u.u_colorMix, colorMix);
      gl.uniform1f(u.u_blackFloor, blackFloor);
      gl.uniform1f(u.u_contrast, contrast);
      gl.uniform1f(u.u_gamma, gamma);
      gl.uniform1f(u.u_highlightKnee, highlightKnee);
      gl.uniform1f(u.u_contours, contours ? 1.0 : 0.0);
      gl.uniform1f(u.u_contourGain, contourGain);

      gl.uniform1f(u.u_bass, bass);
      gl.uniform1f(u.u_mid, mid);
      gl.uniform1f(u.u_high, high);
      gl.uniform1f(u.u_beat, beat);
      gl.uniform1f(u.u_energy, energy);
      gl.uniform4f(u.u_react, react[0], react[1], react[2], react[3]);
      gl.uniform1f(u.u_beatBoost, typeof beatBoost === 'number' ? beatBoost : 0.35);
      gl.uniform1f(u.u_sparkle, sparkleStrength);
      gl.uniform1f(u.u_bannerAlpha, bannerAlpha);

      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return { cols, rows, charW, cellH };
    }

    if (ctx2d) {
      renderFallback2D({
        sourceCanvas,
        viewW,
        viewH,
        cols,
        rows,
        cellH,
        fontSize,
        fontFamily,
        chars,
        bgColor,
        bgRGB,
        themeColor,
        backdropAlpha,
        blackFloor,
        gamma,
        contrast,
        highlightKnee,
      });
    }
    return { cols, rows, charW, cellH };
  }

  return {
    resize,
    clear,
    render,
    ensureMetrics: (rawCharset, fontSize, fontFamily) => ensureGlyphAtlas(rawCharset, fontSize, fontFamily),
    isGpu: () => useGpu && !contextLost && Boolean(gl && !gl.isContextLost()),
    getBackend: () =>
      useGpu && !contextLost && Boolean(gl && !gl.isContextLost()) ? 'webgl2-gpu-ascii' : '2d-ascii-fallback',
  };
}
