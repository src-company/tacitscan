// Warp the entire image together to preserve the ticker palette.
export function printPass(target: HTMLCanvasElement) {
  const gl = target.getContext("webgl2", { antialias: false, alpha: false });
  if (!gl) return null;
  const program = gl.createProgram()!;
  for (const [type, code] of [
    [
      gl.VERTEX_SHADER,
      `#version 300 es
 out vec2 v;
 void main(){
 vec2 pos=vec2(gl_VertexID==1?2.:0.,gl_VertexID==2?2.:0.);
 v=vec2(pos.x,1.-pos.y);
 gl_Position=vec4(2.*pos-1.,0.,1.);
 }`,
    ],
    [
      gl.FRAGMENT_SHADER,
      `#version 300 es
 precision highp float;
 in vec2 v;
 uniform sampler2D art;
 uniform vec2 resolution;
 uniform vec3 phase;
 out vec4 frag;
 void main(){
 float t=phase.x;
 vec2 p=(v-.5)*resolution/resolution.y;
 float outer=smoothstep(.16,.64,length(p));
 float row=p.y*60.;
 float stripe=pow(abs(sin(row*.52+.5*sin(row*.91+t*.35))),15.);
 float wave=sin(1.25*row+t+sin(2.14*row-t*.68))*sin(row*.23+t*.43);
 float dx=(1.-phase.z)*(.0015+.017*outer+.018*phase.y)*(wave+stripe*sin(row*6.+t)*2.);
 vec2 uv=v+vec2(dx*resolution.y/resolution.x,.002*outer*sin(25.*p.x+t+row*.21));
 frag=texture(art,uv);
 }`,
    ],
  ] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, code);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return null;
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
    gl.texParameteri(gl.TEXTURE_2D, wrap, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  const res = gl.getUniformLocation(program, "resolution"),
    phase = gl.getUniformLocation(program, "phase");
  return (
    input: HTMLCanvasElement,
    t: number,
    burst: number,
    alignment: number,
  ) => {
    gl.viewport(0, 0, target.width, target.height);
    gl.uniform2f(res, target.width, target.height);
    gl.uniform3f(phase, t, burst, alignment);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, input);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
}
