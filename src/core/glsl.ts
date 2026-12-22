/** Shared GLSL. Everything visual in this project comes out of functions like these. */

export const NOISE = /* glsl */ `
float hash11(float p){ p=fract(p*.1031); p*=p+33.33; p*=p+p; return fract(p); }
float hash12(vec2 p){ vec3 p3=fract(vec3(p.xyx)*.1031); p3+=dot(p3,p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }
vec2 hash22(vec2 p){ vec3 p3=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973)); p3+=dot(p3,p3.yzx+33.33); return fract((p3.xx+p3.yz)*p3.zy); }
vec3 hash32(vec2 p){ vec3 p3=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973)); p3+=dot(p3,p3.yxz+33.33); return fract((p3.xxy+p3.yzz)*p3.zyx); }
vec3 hash33(vec3 p3){ p3=fract(p3*vec3(.1031,.1030,.0973)); p3+=dot(p3,p3.yxz+33.33); return fract((p3.xxy+p3.yxx)*p3.zyx); }
float hash13(vec3 p3){ p3=fract(p3*.1031); p3+=dot(p3,p3.zyx+31.32); return fract((p3.x+p3.y)*p3.z); }

float vnoise(vec2 p){
  vec2 i=floor(p), f=fract(p); vec2 u=f*f*f*(f*(f*6.-15.)+10.);
  return mix(mix(hash12(i),hash12(i+vec2(1,0)),u.x),mix(hash12(i+vec2(0,1)),hash12(i+vec2(1,1)),u.x),u.y);
}
float vnoise(vec3 p){
  vec3 i=floor(p), f=fract(p); vec3 u=f*f*f*(f*(f*6.-15.)+10.);
  return mix(
    mix(mix(hash13(i),hash13(i+vec3(1,0,0)),u.x),mix(hash13(i+vec3(0,1,0)),hash13(i+vec3(1,1,0)),u.x),u.y),
    mix(mix(hash13(i+vec3(0,0,1)),hash13(i+vec3(1,0,1)),u.x),mix(hash13(i+vec3(0,1,1)),hash13(i+vec3(1,1,1)),u.x),u.y),u.z);
}
const mat2 ROT2=mat2(.8,.6,-.6,.8);
float fbm(vec2 p){ float a=.5,s=0.; for(int i=0;i<5;i++){ s+=a*vnoise(p); p=ROT2*p*2.03+17.1; a*=.5; } return s; }
float fbm3(vec2 p){ float a=.5,s=0.; for(int i=0;i<3;i++){ s+=a*vnoise(p); p=ROT2*p*2.03+17.1; a*=.5; } return s; }
float fbm(vec3 p){ float a=.5,s=0.; for(int i=0;i<4;i++){ s+=a*vnoise(p); p=p.yzx*2.02+11.3; a*=.5; } return s; }
float ign(vec2 p){ return fract(52.9829189*fract(dot(p,vec2(.06711056,.00583715)))); }
float sq(float x){ return x*x; }
float sat1(float x){ return clamp(x,0.,1.); }
`;

/** Square to disc and back (Shirley and Chiu). Keeps texel density even with no pole in the middle. */
export const DISC = /* glsl */ `
vec2 sq2disc(vec2 p){
  if(abs(p.x)<1e-6&&abs(p.y)<1e-6) return vec2(0.);
  float r,phi;
  if(abs(p.x)>abs(p.y)){ r=p.x; phi=.78539816*(p.y/p.x); }
  else { r=p.y; phi=1.57079633-.78539816*(p.x/p.y); }
  return r*vec2(cos(phi),sin(phi));
}
vec2 disc2sq(vec2 d){
  float r=length(d); if(r<1e-6) return vec2(0.);
  float phi=atan(d.y,d.x); if(phi<-.78539816) phi+=6.28318531;
  float q=.78539816; vec2 o;
  if(phi<q) o=vec2(r,phi*r/q);
  else if(phi<3.*q) o=vec2(-(phi-2.*q)*r/q,r);
  else if(phi<5.*q) o=vec2(-r,(phi-4.*q)*-r/q);
  else o=vec2((phi-6.*q)*r/q,-r);
  return o;
}
`;

/** Percentage-closer soft shadows against a single orthographic sun depth map. */
export const SHADOW = /* glsl */ `
uniform sampler2D uShTex;
uniform mat4 uShMat;
uniform vec4 uShP; // world width, world depth range, tan(light radius), bias
float shIgn(vec2 p){ return fract(52.9829189*fract(dot(p,vec2(.06711056,.00583715)))); }
float sunShadow(vec3 wp, vec3 n){
  vec3 c=(uShMat*vec4(wp+n*uShP.w*2.,1.)).xyz*.5+.5;
  if(any(lessThan(c,vec3(.002)))||any(greaterThan(c,vec3(.998)))) return 1.;
  float rot=shIgn(gl_FragCoord.xy)*6.2831853;
  float bias=uShP.w/uShP.y;
  float search=clamp(uShP.z*c.z*uShP.y*.5/uShP.x,.002,.06);
  float sum=0.,cnt=0.;
  for(int i=0;i<14;i++){
    float r=sqrt((float(i)+.5)/14.), a=float(i)*2.3999632+rot;
    float d=texture(uShTex,c.xy+vec2(cos(a),sin(a))*r*search).r;
    if(d<c.z-bias){ sum+=d; cnt+=1.; }
  }
  if(cnt<.5) return 1.;
  float dist=(c.z-sum/cnt)*uShP.y;
  float pen=clamp(dist*uShP.z/uShP.x,.0006,.06);
  float lit=0.;
  for(int i=0;i<28;i++){
    float r=sqrt((float(i)+.5)/28.), a=float(i)*2.3999632+rot;
    float d=texture(uShTex,c.xy+vec2(cos(a),sin(a))*r*pen).r;
    lit+=step(c.z-bias*(1.+r),d);
  }
  return lit/28.;
}
`;

/** Which way a texel of a cube map looks, so a pass can draw one face at a time. */
export const FACE_DIR = /* glsl */ `
vec3 faceDir(vec2 uv,int f){
  vec2 p=uv*2.-1.; vec3 d;
  if(f==0) d=vec3(1.,-p.y,-p.x); else if(f==1) d=vec3(-1.,-p.y,p.x);
  else if(f==2) d=vec3(p.x,1.,p.y); else if(f==3) d=vec3(p.x,-1.,-p.y);
  else if(f==4) d=vec3(p.x,-p.y,1.); else d=vec3(-p.x,-p.y,-1.);
  return normalize(d);
}
`;

export const FSQ_VERT = /* glsl */ `
out vec2 vUv;
void main(){ vUv=position.xy*.5+.5; gl_Position=vec4(position.xy,0.,1.); }
`;
