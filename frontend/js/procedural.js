/* procedural.js — Lightweight single-pass WebGL2 procedural shader engine (6 station-curated shaders + u_morph + 2D fallback) */

const STATION_SLUGS = ['pulse', 'fuzz', 'nocturne', 'groove', 'riot', 'asphalt'];

const STATION_FLOW_PARAMS = {
  pulse: { baseSpeed: 0.34, audioDrive: 0.72 },
  fuzz: { baseSpeed: 0.2, audioDrive: 0.44 },
  nocturne: { baseSpeed: 0.14, audioDrive: 0.24 },
  groove: { baseSpeed: 0.24, audioDrive: 0.48 },
  riot: { baseSpeed: 0.38, audioDrive: 0.86 },
  asphalt: { baseSpeed: 0.28, audioDrive: 0.64 },
};

const DEFAULT_FLOW_PARAMS = { baseSpeed: 0.25, audioDrive: 0.5 };

const VERTEX_SHADER_SRC = `#version 300 es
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

const FRAG_HEADER = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;

uniform float u_time;
uniform float u_phase;
uniform vec2 u_morph;
uniform vec2 u_res;
uniform float u_bass;
uniform float u_mid;
uniform float u_high;
uniform float u_beat;
uniform vec3 u_accent;
uniform float u_energy;
uniform float u_zen;
uniform float u_fade;

const float PI = 3.14159265359;
const float TAU = 6.28318530718;

mat2 rot2(float a) {
  float c = cos(a);
  float s = sin(a);
  return mat2(c, -s, s, c);
}
`;

// 1. PULSE — Hypnotic 3D fractal tunnel / wormhole (Techno & Psychedelic, acid-green / cyan / electric violet, zero red wash)
const SHADER_PULSE = `${FRAG_HEADER}
float polyShape(vec2 q, float foldMix) {
  vec2 aq = abs(q);
  float d4 = max(aq.x, aq.y);
  float d6 = max(aq.x * 0.8660254 + aq.y * 0.5, aq.y);
  float d8 = max(d4, (aq.x + aq.y) * 0.7071068);
  float dCirc = length(q);
  float poly = mix(mix(d4, d6, clamp(foldMix * 2.0, 0.0, 1.0)), mix(d8, dCirc, clamp(foldMix * 2.0 - 1.0, 0.0, 1.0)), step(0.5, foldMix));
  return poly;
}

void main() {
  vec2 p = (gl_FragCoord.xy - 0.5 * u_res) / max(1.0, min(u_res.x, u_res.y));
  float kickZoom = 1.0 - 0.09 * u_beat - 0.05 * u_bass;
  p *= kickZoom;

  float r = length(p);
  float ang = atan(p.y, p.x + 1e-5);

  vec3 acidGreen = vec3(0.14, 1.0, 0.36);
  vec3 elecCyan = vec3(0.04, 0.9, 1.0);
  vec3 elecViolet = vec3(0.56, 0.16, 1.0);

  float twistAmp = mix(0.65, 2.45, u_morph.y);
  float spiralAmt = smoothstep(0.35, 0.95, u_morph.x);
  float speedBias = u_phase * 0.36;

  vec3 col = vec3(0.0);
  for (int i = 0; i < 14; i++) {
    float fi = float(i) / 14.0;
    float depth = fract(fi - speedBias);

    float rotA = depth * twistAmp + u_phase * 0.14 + sin(u_time * 0.18 + fi * TAU) * 0.12;
    vec2 q = rot2(rotA) * p * (0.48 + depth * 2.35);

    // Subtle kaleidoscopic folding modulated by u_morph.x
    vec2 fq = mix(q, abs(q) - vec2(0.14 * u_morph.x), 0.38 * (1.0 - spiralAmt * 0.5));
    float shape = polyShape(fq, u_morph.x);

    // Seamless integer harmonic spiral modulation (zero seam)
    float spiralWave = 0.08 * spiralAmt * (
      sin(ang * 4.0 + depth * 12.0 - u_phase * 1.1) * (1.0 - u_morph.y) +
      sin(ang * 6.0 - depth * 10.0 + u_phase * 0.9) * u_morph.y
    );
    float ringR = 0.32 + 0.05 * u_bass + spiralWave;
    float dist = abs(shape - ringR);

    float lineW = 0.011 + 0.008 * u_beat + 0.005 * u_zen;
    float glow = lineW / (dist + 0.0085);
    glow = pow(clamp(glow, 0.0, 2.0), 1.55);

    // Crisp outer fractal echo
    float subDist = abs(shape - (ringR + 0.095));
    float subGlow = 0.0048 / (subDist + 0.01);

    // Fade smoothly at deep center and near plane
    float depthFade = smoothstep(0.02, 0.18, depth) * smoothstep(1.0, 0.28, depth);

    float palT = fract(fi * 1.5 + u_morph.y * 0.65 + u_time * 0.025);
    vec3 ringCol = palT < 0.333
      ? mix(acidGreen, elecCyan, palT * 3.0)
      : palT < 0.666
        ? mix(elecCyan, elecViolet, (palT - 0.333) * 3.0)
        : mix(elecViolet, acidGreen, (palT - 0.666) * 3.0);

    // Subtle tie to station accent without introducing red wash
    ringCol = mix(ringCol, clamp(vec3(u_accent.r * 0.25, u_accent.g, max(u_accent.b, 0.35)), 0.0, 1.0), 0.16);

    col += ringCol * (glow * 0.56 + subGlow * 0.24) * depthFade * (0.8 + 0.42 * u_energy + 0.35 * u_beat);
  }

  // Delicate hi-hat radial ticks on outer tunnel walls (smooth morph between 6 and 12 spokes)
  float sp6 = pow(max(0.0, cos(ang * 6.0 + u_phase * 0.6)), 18.0);
  float sp12 = pow(max(0.0, cos(ang * 12.0 - u_phase * 0.5)), 20.0);
  float spokes = mix(sp6, sp12, u_morph.x);
  float spokeMask = smoothstep(0.16, 0.55, r) * smoothstep(0.95, 0.45, r);
  col += mix(elecCyan, acidGreen, u_morph.y) * spokes * spokeMask * (0.08 + 0.52 * u_high) * (0.7 + 0.3 * u_zen);

  // Preserve deep black core and outer negative space
  col *= smoothstep(0.04, 0.16, r);
  col = max(col - vec3(0.06), 0.0);
  col *= 1.0 - 0.25 * smoothstep(0.62, 1.2, r);

  fragColor = vec4(clamp(col * u_fade, 0.0, 1.0), 1.0);
}
`;

// 2. FUZZ — Warm slow 60s liquid-light organic plasma / swirling metaball contours (Garage / Stoner / Psych Rock)
const SHADER_FUZZ = `${FRAG_HEADER}
void main() {
  vec2 p = (gl_FragCoord.xy - 0.5 * u_res) / max(1.0, min(u_res.x, u_res.y));
  float swell = 1.0 + 0.16 * u_mid + 0.12 * u_bass;
  float r = length(p);

  // Slow organic oil-lamp swirl
  float swirl = mix(0.6, 2.2, u_morph.y) * exp(-r * 1.15);
  vec2 q = rot2(swirl * sin(u_phase * 0.28) + u_phase * 0.12) * p;
  float scale = mix(1.55, 2.55, u_morph.x);
  vec2 w = q * scale;

  // 2-octave gentle liquid domain warp
  float t = u_phase * 0.55;
  w += 0.28 * vec2(
    sin(w.y * 1.7 + t + u_morph.x * 3.14),
    cos(w.x * 1.6 - t * 0.85 + u_morph.y * 3.14)
  );
  w += 0.14 * vec2(
    cos(w.y * 2.9 - t * 0.7),
    sin(w.x * 2.7 + t * 0.9)
  );

  // 6 floating liquid metaballs
  float field = 0.0;
  float harm = mix(1.0, 1.65, u_morph.y);
  for (int i = 0; i < 6; i++) {
    float fi = float(i);
    float a = fi * 1.0472 + t * (0.28 + 0.06 * fi);
    float rad = (0.42 + 0.24 * sin(t * 0.4 + fi * 2.1)) * (0.9 + 0.18 * u_mid);
    vec2 center = vec2(cos(a * harm), sin(a * 0.85 + fi * 0.7)) * rad;
    float d2 = dot(w - center, w - center) + 0.075;
    field += (0.2 * swell) / d2;
  }

  // Clean black void outside liquid forms; crisp glowing contour ribbons inside
  float bodyMask = smoothstep(1.12, 1.65, field);
  float contour1 = exp(-pow(abs(field - 1.28) * 5.2, 2.0));
  float contour2 = exp(-pow(abs(field - 1.92) * 4.0, 2.0));
  float contour3 = exp(-pow(abs(field - 2.7) * 3.2, 2.0));

  vec3 deepMagenta = vec3(0.78, 0.07, 0.48);
  vec3 burntOrange = vec3(1.0, 0.36, 0.05);
  vec3 warmAmber = vec3(1.0, 0.72, 0.14);
  vec3 creamPeak = vec3(1.0, 0.92, 0.66);

  float colorWave = 0.5 + 0.5 * sin(field * 1.6 - t * 0.7 + u_morph.y * 4.0);
  vec3 liquidCol = mix(deepMagenta, burntOrange, smoothstep(0.15, 0.72, colorWave));
  liquidCol = mix(liquidCol, warmAmber, smoothstep(0.55, 0.95, contour2 + bodyMask * 0.45));
  liquidCol = mix(liquidCol, u_accent, 0.15);

  vec3 col = vec3(0.0);
  col += liquidCol * bodyMask * (0.44 + 0.24 * u_mid + 0.16 * u_zen);
  col += mix(burntOrange, warmAmber, u_morph.x) * contour1 * (0.96 + 0.35 * u_bass);
  col += mix(deepMagenta, warmAmber, 0.55) * contour2 * (0.78 + 0.35 * u_mid);
  col += creamPeak * contour3 * (0.42 + 0.48 * u_beat + 0.2 * u_high);

  // Dark framing keeps generous pure black space around the organic oil-lamp core
  col *= smoothstep(1.18, 0.32, r);
  col = max(col - vec3(0.025), 0.0);

  fragColor = vec4(clamp(col * u_fade, 0.0, 1.0), 1.0);
}
`;

// 3. NOCTURNE — Sparse hypnotic dark spiral / slow concentric mist rings (Lo-fi / Trip-Hop, deep purple/magenta)
const SHADER_NOCTURNE = `${FRAG_HEADER}
void main() {
  vec2 p = (gl_FragCoord.xy - 0.5 * u_res) / max(1.0, min(u_res.x, u_res.y));

  // Calm, slow nocturnal breathing on bass (never nervous/strobing)
  float breath = 1.0 - 0.065 * u_bass - 0.03 * sin(u_phase * 0.8);
  p *= breath;

  float r = length(p);
  float ang = atan(p.y, p.x + 1e-5);

  // Seamless integer-arm spiral blending (2, 3, or 4 arms via u_morph.x)
  float armSel = u_morph.x * 2.0;
  float k1 = armSel < 1.0 ? 2.0 : 3.0;
  float k2 = armSel < 1.0 ? 3.0 : 4.0;
  float kFrac = fract(armSel);

  float logR = log(r + 0.065);
  float twist = mix(5.2, 8.8, u_morph.y);
  float s1 = 0.5 + 0.5 * cos(ang * k1 - logR * twist + u_phase * 0.65);
  float s2 = 0.5 + 0.5 * cos(ang * k2 - logR * twist + u_phase * 0.65);
  float spiral = mix(s1, s2, smoothstep(0.0, 1.0, kFrac));
  spiral = pow(max(spiral, 0.0), 3.4);

  // Slow concentric mist rings drifting outward
  float ringFreq = mix(11.0, 18.0, u_morph.y);
  float rings = 0.5 + 0.5 * sin(r * ringFreq - u_phase * 0.95 + 0.45 * sin(ang * 2.0 + u_phase * 0.25));
  rings = pow(max(rings, 0.0), 4.2);

  // Sparse airy envelope — generous pure black air at center and edges
  float envelope = smoothstep(0.05, 0.2, r) * smoothstep(1.04, 0.24, r);

  vec3 deepPurple = vec3(0.5, 0.16, 0.94);
  vec3 softMagenta = vec3(0.9, 0.22, 0.72);
  vec3 moonlight = vec3(0.82, 0.64, 1.0);

  float tone = 0.5 + 0.5 * sin(r * 4.5 - u_phase * 0.35 + u_morph.x * 3.0);
  vec3 baseCol = mix(deepPurple, softMagenta, tone);
  baseCol = mix(baseCol, u_accent, 0.24);

  vec3 col = vec3(0.0);
  col += baseCol * spiral * envelope * (0.74 + 0.42 * u_bass + 0.2 * u_zen);
  col += mix(softMagenta, moonlight, 0.38) * rings * envelope * (0.54 + 0.32 * u_mid + 0.18 * u_beat);

  // Subtle high-frequency stardust shimmer along spiral ridges only
  float mist = pow(max(0.0, sin(r * 26.0 + ang * 3.0 - u_phase * 0.5)), 8.0) * spiral;
  col += moonlight * mist * envelope * (0.06 + 0.26 * u_high);

  col = max(col - vec3(0.02), 0.0);

  fragColor = vec4(clamp(col * u_fade, 0.0, 1.0), 1.0);
}
`;

// 4. GROOVE — Elastic dub ripples & undulating harmonic wave rings (Reggae, warm gold / green / earthy tones)
const SHADER_GROOVE = `${FRAG_HEADER}
void main() {
  vec2 p = (gl_FragCoord.xy - 0.5 * u_res) / max(1.0, min(u_res.x, u_res.y));

  // Soft elastic bounce driven by bassline
  float bounce = 1.0 - 0.08 * u_bass - 0.05 * u_beat;
  p *= bounce;
  float r = length(p);

  // 3 interference wave centers gliding smoothly with u_morph
  float orbitR = mix(0.14, 0.36, u_morph.x);
  float t = u_phase * 0.52;
  vec2 c1 = vec2(cos(t * 0.55), sin(t * 0.48)) * orbitR;
  vec2 c2 = vec2(cos(t * 0.42 + 2.094), sin(t * 0.61 + 2.094)) * orbitR * (0.75 + 0.4 * u_morph.y);
  vec2 c3 = vec2(cos(-t * 0.36 + 4.188), sin(-t * 0.5 + 4.188)) * orbitR * 0.85;

  float d1 = length(p - c1);
  float d2 = length(p - c2);
  float d3 = length(p - c3);

  float freq = mix(11.5, 19.5, u_morph.y);
  float phaseShift = u_phase * 1.45 + u_bass * 1.1;

  float w1 = sin(d1 * freq - phaseShift);
  float w2 = sin(d2 * freq * 0.92 - phaseShift * 0.9);
  float w3 = sin(d3 * freq * 1.08 - phaseShift * 1.05);

  float interference = (w1 + w2 + w3) / 3.0;
  // Crisp glowing crests separated by wide pure-black troughs
  float crest = pow(max(interference, 0.0), 3.6);
  float ringEdge = exp(-pow(abs(interference - 0.52) * 8.5, 2.0));

  // Elastic dub echo ring from center
  float dubWave = sin(r * (freq * 0.72) - u_phase * 1.85);
  float dubRing = pow(max(dubWave, 0.0), 7.5) * smoothstep(0.06, 0.2, r);

  vec3 reggaeGold = vec3(1.0, 0.78, 0.08);
  vec3 dubGreen = vec3(0.12, 0.88, 0.34);
  vec3 earthAmber = vec3(0.88, 0.38, 0.07);

  float bandMix = 0.5 + 0.5 * sin((d1 - d2) * 5.0 + u_morph.x * 4.0);
  vec3 waveCol = mix(dubGreen, reggaeGold, bandMix);
  waveCol = mix(waveCol, earthAmber, smoothstep(0.55, 0.95, r) * 0.55);
  waveCol = mix(waveCol, u_accent, 0.16);

  float vignette = smoothstep(1.12, 0.25, r);
  vec3 col = vec3(0.0);
  col += waveCol * crest * (0.68 + 0.42 * u_bass + 0.18 * u_zen);
  col += mix(reggaeGold, dubGreen, 0.4) * ringEdge * (0.28 + 0.24 * u_mid);
  col += reggaeGold * dubRing * (0.36 + 0.45 * u_beat + 0.18 * u_high);

  col *= vignette;
  col = max(col - vec3(0.025), 0.0);

  fragColor = vec4(clamp(col * u_fade, 0.0, 1.0), 1.0);
}
`;

// 5. RIOT — Raw high-contrast geometric energy / jagged shockwave rings & dynamic waveform arcs (Punk & Hard Rock)
const SHADER_RIOT = `${FRAG_HEADER}
void main() {
  vec2 p = (gl_FragCoord.xy - 0.5 * u_res) / max(1.0, min(u_res.x, u_res.y));

  // Tight punchy kick/snare recoil
  float punch = 1.0 - 0.11 * u_beat - 0.06 * (u_bass * 0.6 + u_mid * 0.4);
  p *= punch;

  float r = length(p);
  float ang = atan(p.y, p.x + 1e-5);

  vec3 riotRed = mix(u_accent, vec3(1.0, 0.12, 0.08), 0.35);
  vec3 hotWhite = vec3(1.0, 0.95, 0.92);

  // Jagged angular distortion controlled smoothly by u_morph.x (integer harmonics -> zero seam)
  float jagAmp = mix(0.045, 0.145, u_morph.x) * (0.65 + 0.65 * u_mid + 0.55 * u_beat);
  float h1 = abs(fract((ang / TAU) * 6.0 + u_phase * 0.12) * 2.0 - 1.0) * 2.0 - 1.0;
  float h2 = abs(fract((ang / TAU) * 10.0 - u_phase * 0.18) * 2.0 - 1.0) * 2.0 - 1.0;
  float jagged = mix(h1, h2, u_morph.y) * jagAmp;

  vec3 col = vec3(0.0);

  // 6 expanding raw geometric shockwave rings
  for (int i = 0; i < 6; i++) {
    float fi = float(i) / 6.0;
    float waveR = fract(fi + u_phase * 0.46);
    float radius = 0.08 + waveR * 0.88;
    float d = abs((r + jagged * (0.5 + 0.8 * waveR)) - radius);

    float thickness = 0.0045 + 0.0055 * u_beat + 0.003 * u_bass;
    float core = exp(-pow(d / thickness, 2.0));
    float halo = (thickness * 2.2) / (d + 0.014);
    float fade = smoothstep(0.02, 0.14, waveR) * smoothstep(1.0, 0.45, waveR);

    col += riotRed * (halo * 0.24 + core * 0.82) * fade * (0.72 + 0.45 * u_energy);
    col += hotWhite * core * fade * (0.28 + 0.68 * u_beat + 0.25 * u_high);
  }

  // 2 sharp dynamic waveform arcs cutting across the frame
  vec2 rp = rot2(mix(-0.28, 0.28, u_morph.y)) * p;
  float amp1 = (0.06 + 0.18 * u_mid + 0.14 * u_beat) * exp(-abs(rp.x) * 1.45);
  float waveY1 = sin(rp.x * mix(12.0, 22.0, u_morph.x) + u_phase * 3.2) * amp1
               + sin(rp.x * 29.0 - u_phase * 4.5) * amp1 * 0.35;
  float dWave1 = abs(rp.y - waveY1);
  float arc1 = exp(-pow(dWave1 / (0.006 + 0.005 * u_beat), 2.0)) * smoothstep(0.95, 0.35, abs(rp.x));

  float amp2 = (0.04 + 0.14 * u_bass + 0.1 * u_high) * exp(-abs(rp.x) * 1.6);
  float waveY2 = cos(rp.x * mix(16.0, 26.0, u_morph.y) - u_phase * 2.6) * amp2;
  float dWave2 = abs(rp.y - waveY2);
  float arc2 = exp(-pow(dWave2 / 0.007, 2.0)) * smoothstep(0.92, 0.3, abs(rp.x));

  col += riotRed * (arc1 * 0.9 + arc2 * 0.55);
  col += hotWhite * arc1 * (0.35 + 0.6 * u_beat);

  // Keep stark pure black negative space
  col = max(col - vec3(0.03), 0.0);
  col *= (0.9 + 0.15 * u_zen);

  fragColor = vec4(clamp(col * u_fade, 0.0, 1.0), 1.0);
}
`;

// 6. ASPHALT — Nocturnal perspective horizon/wireframe grid + 808 concentric shockwaves (Hip Hop / Rap)
const SHADER_ASPHALT = `${FRAG_HEADER}
void main() {
  vec2 p = (gl_FragCoord.xy - 0.5 * u_res) / max(1.0, min(u_res.x, u_res.y));

  // Tight 808 head-nod pulse
  float nod = 0.038 * u_beat + 0.022 * u_bass;
  float horizonY = mix(-0.08, 0.1, u_morph.x) - nod;

  vec3 streetPurple = mix(u_accent, vec3(0.68, 0.24, 1.0), 0.42);
  vec3 neonCyan = vec3(0.22, 0.88, 1.0);
  vec3 peakWhite = vec3(0.96, 0.92, 1.0);

  vec3 col = vec3(0.0);

  // Lower plane: clean nocturnal perspective wireframe grid
  float py = p.y - horizonY;
  if (py < -0.004) {
    float tilt = mix(0.75, 1.35, u_morph.x);
    float z = tilt / (-py + 0.02);
    float gx = p.x * z * mix(0.85, 1.3, u_morph.y);
    float gz = z * 0.55 + u_phase * 1.15;

    float lineX = abs(fract(gx + 0.5) - 0.5);
    float lineZ = abs(fract(gz) - 0.5);

    float wX = 0.042 + 0.018 * clamp(z * 0.08, 0.0, 1.0);
    float wZ = 0.048 + 0.02 * clamp(z * 0.08, 0.0, 1.0);

    float gridX = smoothstep(wX, wX * 0.2, lineX);
    float gridZ = smoothstep(wZ, wZ * 0.2, lineZ);
    float grid = max(gridX, gridZ);

    // Distance fade toward horizon so lines never alias into noise
    float depthFade = smoothstep(22.0, 2.0, z) * smoothstep(-0.004, -0.045, py);
    float sideFade = smoothstep(1.28, 0.32, abs(p.x));

    // Travelling 808 energy wave rolling down the grid
    float roadPulse = pow(0.5 + 0.5 * sin(z * 0.85 - u_phase * 2.4), 4.0) * (0.38 + 0.62 * u_bass);

    vec3 gridCol = mix(streetPurple, neonCyan, 0.32 + 0.35 * roadPulse);
    col += gridCol * grid * depthFade * sideFade * (0.82 + 0.45 * u_energy + 0.38 * u_beat);
    col += peakWhite * (gridX * gridZ) * depthFade * sideFade * (0.35 + 0.55 * u_beat);
  }

  // Crisp glowing horizon seam
  float horizDist = abs(py);
  float horizLine = exp(-pow(horizDist / (0.007 + 0.005 * u_beat), 2.0)) * smoothstep(1.18, 0.15, abs(p.x));
  col += mix(streetPurple, peakWhite, 0.4 + 0.4 * u_beat) * horizLine * (0.78 + 0.45 * u_bass);

  // Upper sky & horizon center: 808 concentric shockwaves
  vec2 sp = vec2(p.x, py - 0.06);
  float sr = length(sp);
  float sang = atan(sp.y, sp.x + 1e-5);
  float ringCount = mix(4.0, 6.0, u_morph.y);

  for (int i = 0; i < 6; i++) {
    float fi = float(i);
    float ringVis = clamp(ringCount - fi, 0.0, 1.0);
    float tWave = fract(fi / 6.0 + u_phase * 0.34);
    float targetR = 0.05 + tWave * (0.76 + 0.12 * u_bass);
    float dRing = abs(sr - targetR);

    // Segmented arc mask on upper hemisphere for nocturnal architectural feel
    float arcSeg = mix(1.0, 0.48 + 0.52 * smoothstep(-0.2, 0.35, cos(sang * 4.0 + u_phase * 0.3)), u_morph.y);
    float skyMask = smoothstep(-0.08, 0.08, py) * smoothstep(1.0, 0.22, tWave) * smoothstep(0.02, 0.12, tWave) * ringVis;

    float ringW = 0.009 + 0.007 * u_beat + 0.004 * u_bass;
    float ringCore = exp(-pow(dRing / ringW, 2.0));
    float ringHalo = (ringW * 2.4) / (dRing + 0.016);

    col += mix(streetPurple, neonCyan, fi / 6.0 * 0.45) * (ringCore * 0.96 + ringHalo * 0.3) * skyMask * arcSeg * (0.8 + 0.48 * u_bass + 0.36 * u_beat);
    col += peakWhite * ringCore * skyMask * arcSeg * (0.28 + 0.58 * u_beat);
  }

  // Crisp snare ticks along horizon skyline (u_high)
  float barGrid = abs(fract(p.x * 14.0) - 0.5);
  float barMask = smoothstep(0.18, 0.08, barGrid) * step(0.0, py);
  float barH = (0.02 + 0.16 * u_high + 0.08 * u_mid) * (0.35 + 0.65 * abs(sin(floor(p.x * 14.0) * 1.9 + u_phase * 0.7))) * smoothstep(0.85, 0.1, abs(p.x));
  float barFill = smoothstep(barH + 0.005, barH - 0.005, py) * step(0.003, barH);
  col += mix(neonCyan, peakWhite, 0.45) * barMask * barFill * (0.38 + 0.45 * u_high);

  col = max(col - vec3(0.02), 0.0);
  col *= (0.92 + 0.14 * u_zen);

  fragColor = vec4(clamp(col * u_fade, 0.0, 1.0), 1.0);
}
`;

const SHADER_SOURCES = {
  pulse: SHADER_PULSE,
  fuzz: SHADER_FUZZ,
  nocturne: SHADER_NOCTURNE,
  groove: SHADER_GROOVE,
  riot: SHADER_RIOT,
  asphalt: SHADER_ASPHALT,
};

function easeInOutSmooth(t) {
  const x = t < 0 ? 0 : t > 1 ? 1 : t;
  return x * x * (3 - 2 * x);
}

function easeOutCubic(t) {
  const x = t < 0 ? 0 : t > 1 ? 1 : t;
  return 1 - Math.pow(1 - x, 3);
}

function resolveSlug(slug) {
  const key = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(SHADER_SOURCES, key) ? key : 'pulse';
}

export function getProceduralStationSlugs() {
  return STATION_SLUGS.slice();
}

export function createProceduralEngine() {
  const glCanvas = document.createElement('canvas');
  glCanvas.width = 640;
  glCanvas.height = 360;

  let gl = null;
  let vao = null;
  let vertexShader = null;
  let webglAvailable = false;
  let contextLost = false;
  let lastCompileError = '';

  const programCache = new Map(); // slug -> { program, uniforms }
  const failedSlugs = new Set();

  // Persistent animation & morph state (zero per-frame allocations)
  let currentSlug = 'pulse';
  let pendingSlug = null;
  let fadePhase = 'idle'; // 'idle' | 'out' | 'in'
  let fadeVal = 1.0;
  const FADE_OUT_SEC = 0.34;
  const FADE_IN_SEC = 0.46;

  let totalTimeSec = 0;
  let phase = 0;
  let flowSpeed = 1.0;
  let smoothZen = 0;

  // Smooth u_morph state ([0, 1] x [0, 1])
  const morphCurrent = new Float32Array([0.32, 0.44]);
  const morphStart = new Float32Array([0.32, 0.44]);
  const morphTarget = new Float32Array([0.32, 0.44]);
  let morphElapsed = 14.0;
  let morphDuration = 14.0;
  let morphManualEase = false;
  let autoMorphCountdown = 68 + Math.random() * 20;

  // Reused accent RGB float triplet [0, 1]
  const accentVec = new Float32Array([1.0, 0.16, 0.16]);

  // 2D fallback state
  let fallbackCtx = null;

  function initWebGL() {
    try {
      gl = glCanvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: false,
        powerPreference: 'low-power',
      });
    } catch (_) {
      gl = null;
    }

    if (!gl) {
      webglAvailable = false;
      return false;
    }

    vertexShader = compileShader(gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
    if (!vertexShader) {
      webglAvailable = false;
      gl = null;
      return false;
    }

    vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);

    glCanvas.addEventListener(
      'webglcontextlost',
      (ev) => {
        ev.preventDefault();
        contextLost = true;
      },
      false,
    );

    glCanvas.addEventListener(
      'webglcontextrestored',
      () => {
        contextLost = false;
        programCache.clear();
        failedSlugs.clear();
        vertexShader = compileShader(gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
        vao = gl.createVertexArray();
        if (vao) gl.bindVertexArray(vao);
      },
      false,
    );

    webglAvailable = true;
    return true;
  }

  function compileShader(type, source) {
    if (!gl) return null;
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      lastCompileError = gl.getShaderInfoLog(shader) || 'GLSL compile error';
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[procedural] GLSL compile error:', lastCompileError);
      }
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  function getOrCompileProgram(slug) {
    const key = resolveSlug(slug);
    if (programCache.has(key)) {
      return programCache.get(key);
    }
    if (!gl || !vertexShader || contextLost || failedSlugs.has(key)) {
      return null;
    }

    const fragSrc = SHADER_SOURCES[key];
    const fragShader = compileShader(gl.FRAGMENT_SHADER, fragSrc);
    if (!fragShader) {
      failedSlugs.add(key);
      return null;
    }

    const program = gl.createProgram();
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragShader);
    gl.linkProgram(program);
    gl.deleteShader(fragShader);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      lastCompileError = gl.getProgramInfoLog(program) || 'GLSL link error';
      if (typeof console !== 'undefined' && console.warn) {
        console.warn(`[procedural] GLSL link error (${key}):`, lastCompileError);
      }
      gl.deleteProgram(program);
      failedSlugs.add(key);
      return null;
    }

    const entry = {
      program,
      uniforms: {
        u_time: gl.getUniformLocation(program, 'u_time'),
        u_phase: gl.getUniformLocation(program, 'u_phase'),
        u_morph: gl.getUniformLocation(program, 'u_morph'),
        u_res: gl.getUniformLocation(program, 'u_res'),
        u_bass: gl.getUniformLocation(program, 'u_bass'),
        u_mid: gl.getUniformLocation(program, 'u_mid'),
        u_high: gl.getUniformLocation(program, 'u_high'),
        u_beat: gl.getUniformLocation(program, 'u_beat'),
        u_accent: gl.getUniformLocation(program, 'u_accent'),
        u_energy: gl.getUniformLocation(program, 'u_energy'),
        u_zen: gl.getUniformLocation(program, 'u_zen'),
        u_fade: gl.getUniformLocation(program, 'u_fade'),
      },
    };
    programCache.set(key, entry);
    return entry;
  }

  function pickNextMorphTarget({ durationSec, manual = false } = {}) {
    let tx = Math.random() * 0.9 + 0.05;
    let ty = Math.random() * 0.9 + 0.05;
    for (let i = 0; i < 8; i++) {
      const dx = tx - morphCurrent[0];
      const dy = ty - morphCurrent[1];
      if (dx * dx + dy * dy >= 0.14) break;
      tx = Math.random() * 0.9 + 0.05;
      ty = Math.random() * 0.9 + 0.05;
    }
    morphStart[0] = morphCurrent[0];
    morphStart[1] = morphCurrent[1];
    morphTarget[0] = tx;
    morphTarget[1] = ty;
    morphElapsed = 0;
    morphManualEase = Boolean(manual);
    morphDuration =
      typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0.2
        ? durationSec
        : 12.0 + Math.random() * 3.0;
    autoMorphCountdown = 65.0 + Math.random() * 25.0;
    return [tx, ty];
  }

  function resize(width, height) {
    const w = Math.max(160, Math.round(width));
    const h = Math.max(120, Math.round(height));
    if (glCanvas.width !== w || glCanvas.height !== h) {
      glCanvas.width = w;
      glCanvas.height = h;
      if (gl && !contextLost) {
        gl.viewport(0, 0, w, h);
      }
    }
  }

  function setStation(slug, { instant = false } = {}) {
    const key = resolveSlug(slug);
    if (instant || !totalTimeSec) {
      currentSlug = key;
      pendingSlug = null;
      fadePhase = 'idle';
      fadeVal = 1.0;
      if (webglAvailable && !contextLost) {
        getOrCompileProgram(key);
      }
      return;
    }
    if (key === currentSlug && !pendingSlug) {
      return;
    }
    pendingSlug = key;
    if (fadePhase === 'idle' || fadePhase === 'in') {
      fadePhase = 'out';
    }
    // Pre-compile target shader cleanly before fade finishes
    if (webglAvailable && !contextLost) {
      getOrCompileProgram(key);
    }
  }

  function setFlowSpeed(val) {
    const n = Number(val);
    if (Number.isFinite(n)) {
      flowSpeed = Math.max(0.4, Math.min(1.8, n));
    }
  }

  function drawFallbackProcedural2D(targetCtx, w, h, slug, bass, mid, high, beat, energy, accentRGB) {
    if (!targetCtx) return;
    targetCtx.save();
    targetCtx.setTransform(1, 0, 0, 1, 0, 0);
    targetCtx.fillStyle = '#000000';
    targetCtx.fillRect(0, 0, w, h);

    const cx = w * 0.5;
    const cy = h * 0.5;
    const minDim = Math.min(w, h);
    const r0 = accentRGB[0] | 0;
    const g0 = accentRGB[1] | 0;
    const b0 = accentRGB[2] | 0;

    if (slug === 'asphalt') {
      const horizonY = cy + (morphCurrent[0] - 0.5) * h * 0.14 - beat * 12;
      targetCtx.strokeStyle = `rgba(${r0},${g0},${b0},${(0.45 + energy * 0.45).toFixed(2)})`;
      targetCtx.lineWidth = 1.2;
      targetCtx.beginPath();
      targetCtx.moveTo(0, horizonY);
      targetCtx.lineTo(w, horizonY);
      for (let i = -8; i <= 8; i++) {
        targetCtx.moveTo(cx + i * 16, horizonY);
        targetCtx.lineTo(cx + i * (w * 0.14), h);
      }
      for (let j = 1; j <= 7; j++) {
        const t = ((j / 7 + phase * 0.25) % 1);
        const y = horizonY + t * t * (h - horizonY);
        targetCtx.moveTo(0, y);
        targetCtx.lineTo(w, y);
      }
      targetCtx.stroke();
      for (let k = 0; k < 4; k++) {
        const rad = (((k / 4 + phase * 0.22) % 1) * minDim * 0.42) * (1 + bass * 0.15);
        targetCtx.beginPath();
        targetCtx.arc(cx, horizonY - 8, rad, Math.PI, 0);
        targetCtx.stroke();
      }
    } else if (slug === 'riot') {
      for (let k = 0; k < 5; k++) {
        const prog = (k / 5 + phase * 0.35) % 1;
        const rad = prog * minDim * 0.46 * (1 + beat * 0.12);
        const sides = 6 + Math.round(morphCurrent[0] * 4);
        targetCtx.strokeStyle = k === 0 && beat > 0.35 ? '#ffffff' : `rgba(${r0},${g0},${b0},${((1 - prog) * 0.9).toFixed(2)})`;
        targetCtx.lineWidth = 1.6 + beat * 1.4;
        targetCtx.beginPath();
        for (let s = 0; s <= sides; s++) {
          const a = (s / sides) * Math.PI * 2 + phase * 0.2;
          const jag = 1 + (s % 2 === 0 ? 0.12 : -0.12) * (0.5 + mid);
          const x = cx + Math.cos(a) * rad * jag;
          const y = cy + Math.sin(a) * rad * jag;
          if (s === 0) targetCtx.moveTo(x, y);
          else targetCtx.lineTo(x, y);
        }
        targetCtx.stroke();
      }
    } else {
      const rings = slug === 'pulse' ? 10 : 7;
      for (let k = 0; k < rings; k++) {
        const prog = (k / rings + phase * 0.22) % 1;
        const rad = Math.max(8, prog * minDim * 0.45 * (1 + bass * 0.14));
        const alpha = Math.sin(prog * Math.PI) * (0.55 + energy * 0.35) * fadeVal;
        if (slug === 'pulse') {
          const hue = (135 + k * 24 + morphCurrent[1] * 80) % 280;
          targetCtx.strokeStyle = `hsla(${hue}, 92%, 58%, ${alpha.toFixed(2)})`;
        } else if (slug === 'fuzz') {
          const hue = 18 + (k % 3) * 14 + morphCurrent[1] * 25;
          targetCtx.strokeStyle = `hsla(${hue}, 90%, 54%, ${alpha.toFixed(2)})`;
        } else if (slug === 'groove') {
          const hue = 46 + (k % 2) * 74;
          targetCtx.strokeStyle = `hsla(${hue}, 82%, 52%, ${alpha.toFixed(2)})`;
        } else {
          targetCtx.strokeStyle = `rgba(${r0},${g0},${b0},${alpha.toFixed(2)})`;
        }
        targetCtx.lineWidth = 1.5 + beat * 1.5 + high * 0.8;
        targetCtx.beginPath();
        const ox = Math.cos(phase * 0.4 + k) * minDim * 0.05 * morphCurrent[0];
        const oy = Math.sin(phase * 0.35 + k) * minDim * 0.05 * morphCurrent[1];
        targetCtx.arc(cx + ox, cy + oy, rad, 0, Math.PI * 2);
        targetCtx.stroke();
      }
    }

    if (fadeVal < 0.999) {
      targetCtx.fillStyle = `rgba(0,0,0,${(1 - fadeVal).toFixed(3)})`;
      targetCtx.fillRect(0, 0, w, h);
    }
    targetCtx.restore();
  }

  function render({
    dtSec,
    bass,
    mid,
    high,
    beat,
    energy,
    zenActive,
    accentRGB,
    targetCanvas,
    targetCtx,
    blitToTarget = true,
  }) {
    const dt = Math.min(0.05, Math.max(0.001, Number(dtSec) || 0.016));
    totalTimeSec += dt;

    const flowParams = STATION_FLOW_PARAMS[currentSlug] || DEFAULT_FLOW_PARAMS;
    phase += (flowParams.baseSpeed + flowParams.audioDrive * energy) * flowSpeed * dt;
    if (phase > 62831.853) {
      phase -= 62831.853;
    }

    // Smooth zen factor
    const zenTarget = zenActive ? 1.0 : 0.0;
    smoothZen += (zenTarget - smoothZen) * (1 - Math.exp(-dt / 0.55));

    // Smooth u_morph easing + 65–90s organic autonomous drift
    if (morphElapsed < morphDuration) {
      morphElapsed = Math.min(morphDuration, morphElapsed + dt);
      const frac = morphElapsed / morphDuration;
      const t = morphManualEase ? easeOutCubic(frac) : easeInOutSmooth(frac);
      morphCurrent[0] = morphStart[0] + (morphTarget[0] - morphStart[0]) * t;
      morphCurrent[1] = morphStart[1] + (morphTarget[1] - morphStart[1]) * t;
    } else {
      autoMorphCountdown -= dt;
      if (autoMorphCountdown <= 0) {
        pickNextMorphTarget();
      }
    }

    // Smooth ~0.8s station transition fade
    if (fadePhase === 'out') {
      fadeVal = Math.max(0, fadeVal - dt / FADE_OUT_SEC);
      if (fadeVal <= 0.001) {
        fadeVal = 0;
        if (pendingSlug) {
          currentSlug = pendingSlug;
          pendingSlug = null;
        }
        fadePhase = 'in';
      }
    } else if (fadePhase === 'in') {
      fadeVal = Math.min(1, fadeVal + dt / FADE_IN_SEC);
      if (fadeVal >= 0.999) {
        fadeVal = 1;
        fadePhase = 'idle';
      }
    }

    accentVec[0] = (accentRGB && accentRGB[0] !== undefined ? accentRGB[0] : 255) / 255;
    accentVec[1] = (accentRGB && accentRGB[1] !== undefined ? accentRGB[1] : 42) / 255;
    accentVec[2] = (accentRGB && accentRGB[2] !== undefined ? accentRGB[2] : 42) / 255;

    const w = glCanvas.width;
    const h = glCanvas.height;

    if (webglAvailable && gl && !contextLost) {
      const entry = getOrCompileProgram(currentSlug);
      if (entry) {
        const u = entry.uniforms;
        gl.viewport(0, 0, w, h);
        gl.useProgram(entry.program);
        gl.bindVertexArray(vao);

        gl.uniform1f(u.u_time, totalTimeSec);
        gl.uniform1f(u.u_phase, phase);
        gl.uniform2f(u.u_morph, morphCurrent[0], morphCurrent[1]);
        gl.uniform2f(u.u_res, w, h);
        gl.uniform1f(u.u_bass, bass);
        gl.uniform1f(u.u_mid, mid);
        gl.uniform1f(u.u_high, high);
        gl.uniform1f(u.u_beat, beat);
        gl.uniform3f(u.u_accent, accentVec[0], accentVec[1], accentVec[2]);
        gl.uniform1f(u.u_energy, energy);
        gl.uniform1f(u.u_zen, smoothZen);
        gl.uniform1f(u.u_fade, fadeVal);

        gl.drawArrays(gl.TRIANGLES, 0, 3);

        if (blitToTarget && targetCtx && targetCanvas) {
          targetCtx.setTransform(1, 0, 0, 1, 0, 0);
          targetCtx.drawImage(glCanvas, 0, 0, w, h, 0, 0, targetCanvas.width, targetCanvas.height);
        }
        return glCanvas;
      }
    }

    // 2D Canvas procedural fallback when WebGL2 is unavailable
    if (targetCtx && targetCanvas) {
      drawFallbackProcedural2D(
        targetCtx,
        targetCanvas.width,
        targetCanvas.height,
        currentSlug,
        bass,
        mid,
        high,
        beat,
        energy,
        accentRGB || [255, 42, 42],
      );
      return targetCanvas;
    }

    if (!fallbackCtx) {
      fallbackCtx = glCanvas.getContext('2d');
    }
    if (fallbackCtx) {
      drawFallbackProcedural2D(
        fallbackCtx,
        w,
        h,
        currentSlug,
        bass,
        mid,
        high,
        beat,
        energy,
        accentRGB || [255, 42, 42],
      );
    }
    return glCanvas;
  }

  function compileAllForDiagnostics() {
    if (!webglAvailable || !gl || contextLost) {
      return { webgl2: false, compiled: [], failed: STATION_SLUGS.slice(), lastError: lastCompileError };
    }
    const compiled = [];
    const failed = [];
    for (const slug of STATION_SLUGS) {
      if (getOrCompileProgram(slug)) {
        compiled.push(slug);
      } else {
        failed.push(slug);
      }
    }
    return { webgl2: true, compiled, failed, lastError: lastCompileError };
  }

  initWebGL();

  return {
    resize,
    setStation,
    setFlowSpeed,
    render,
    morphNow: (durationSec = 4.5) => pickNextMorphTarget({ durationSec, manual: true }),
    triggerTrackMorph: () => pickNextMorphTarget({ durationSec: 12.0 + Math.random() * 3.0, manual: false }),
    getSourceCanvas: () => glCanvas,
    getBackend: () => (webglAvailable && !contextLost && !failedSlugs.has(currentSlug) ? 'procedural-webgl2' : 'procedural-2d'),
    getMorph: () => [morphCurrent[0], morphCurrent[1]],
    getMorphTarget: () => [morphTarget[0], morphTarget[1]],
    getFlowSpeed: () => flowSpeed,
    getActiveSlug: () => currentSlug,
    getLastCompileError: () => lastCompileError,
    compileAllForDiagnostics,
  };
}
