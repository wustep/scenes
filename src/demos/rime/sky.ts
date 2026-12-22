import * as THREE from 'three';

/*
 * Four skies over one snowfield. Each is a handful of colours and strengths, so
 * going from dawn to an aurora is a blend and not a cut.
 */

const rgb = (r: number, g: number, b: number) => new THREE.Color(r, g, b);

export interface Hour {
  label: string;
  /** Zenith, middle, horizon by the sun, horizon away from it, sunlight, high cloud, far trees, near trees, two lights in the trees, snow below, snow at the horizon. */
  colours: THREE.Color[];
  /** Radiance of the disc, glow around it, lights among the trees, how much of a night it is. */
  strength: THREE.Vector4;
  key: number;
  elevation: number;
  exposure: number;
  contrast: number;
}

export const HOURS: Hour[] = [
  {
    label: 'Dawn',
    colours: [rgb(0.1, 0.19, 0.42), rgb(0.36, 0.42, 0.64), rgb(1.25, 0.66, 0.38), rgb(0.74, 0.5, 0.62), rgb(1, 0.56, 0.25), rgb(1.45, 1.16, 1.2), rgb(0.13, 0.18, 0.32), rgb(0.017, 0.032, 0.062), rgb(1, 0.5, 0.22), rgb(1, 0.78, 0.52), rgb(0.085, 0.13, 0.27), rgb(0.13, 0.175, 0.31)],
    strength: new THREE.Vector4(20, 1, 2.6, 0),
    key: 5.2,
    elevation: 0.105,
    exposure: 1,
    contrast: 1.34,
  },
  {
    label: 'Day',
    colours: [rgb(0.035, 0.13, 0.5), rgb(0.12, 0.33, 0.88), rgb(0.6, 0.8, 1.08), rgb(0.36, 0.6, 1.05), rgb(1, 0.92, 0.79), rgb(1.9, 1.92, 2), rgb(0.15, 0.26, 0.46), rgb(0.014, 0.038, 0.066), rgb(1, 0.95, 0.85), rgb(0.85, 0.95, 1), rgb(0.12, 0.21, 0.45), rgb(0.2, 0.31, 0.58)],
    strength: new THREE.Vector4(44, 0.3, 0.45, 0),
    key: 5.4,
    elevation: 0.4,
    exposure: 0.88,
    contrast: 1.42,
  },
  {
    label: 'Dusk',
    colours: [rgb(0.016, 0.04, 0.16), rgb(0.075, 0.12, 0.36), rgb(1.1, 0.36, 0.27), rgb(0.27, 0.2, 0.4), rgb(1, 0.42, 0.36), rgb(0.62, 0.34, 0.56), rgb(0.05, 0.06, 0.14), rgb(0.005, 0.009, 0.024), rgb(1, 0.36, 0.09), rgb(1, 0.58, 0.24), rgb(0.03, 0.05, 0.135), rgb(0.06, 0.08, 0.19)],
    strength: new THREE.Vector4(0, 0.6, 3.6, 0.12),
    key: 0.95,
    elevation: 0.07,
    exposure: 1.55,
    contrast: 1.32,
  },
  {
    label: 'Aurora',
    colours: [rgb(0.0025, 0.006, 0.02), rgb(0.006, 0.017, 0.042), rgb(0.018, 0.05, 0.066), rgb(0.01, 0.028, 0.048), rgb(0.6, 0.78, 1), rgb(0, 0, 0), rgb(0.007, 0.014, 0.024), rgb(0.0012, 0.0026, 0.006), rgb(1, 0.46, 0.17), rgb(1, 0.7, 0.4), rgb(0.01, 0.021, 0.044), rgb(0.018, 0.036, 0.064)],
    strength: new THREE.Vector4(9, 0.05, 0.7, 1),
    key: 0.62,
    elevation: 0.2,
    exposure: 1.75,
    contrast: 1.3,
  },
];

/** Needs NOISE. Define BAKE for the copy that ends up in reflections, where the trees are small and sharp. */
export const SKY = /* glsl */ `
uniform vec3 uSun; uniform vec3 uPal[12]; uniform vec4 uSkyK; uniform float uCold,uKey,uTime; uniform samplerCube uAur;
vec3 sunTint(){ return uPal[4]; }
vec3 snowFar(vec3 d,float az){
  vec3 c=mix(uPal[10],uPal[11],smoothstep(-.35,0.,d.y))*mix(1.,.55,uCold); float g=uKey/5.2;
  float path=pow(max(az,0.),60.)*exp(d.y*5.)+.13*pow(max(az,0.),9.)*exp(d.y*7.);
  float drift=fbm3(vec2(atan(d.x,-d.z)*7.,1./(abs(d.y)+.05)));
  return c*(.78+.45*drift)+sunTint()*g*(1.15*path*(.5+.9*drift)+.06*exp(d.y*9.));
}
vec3 bokeh(vec2 p){
  vec3 s=vec3(0.); vec2 g=p*26.; vec2 i0=floor(g);
  for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ vec2 i=i0+vec2(x,y); vec3 h=hash32(i+71.); if(h.z<.40) continue;
    vec2 c=i+.5+(h.xy-.5)*.9; float r=.20+.36*hash12(i+9.); float d=length(g-c)/r;
    float disc=smoothstep(1.,.86,d)*(.66+.34*smoothstep(.4,.95,d)); s+=disc*mix(uPal[8],uPal[9],h.x)*(.15+1.7*h.y*h.y*h.y); }
  return s;
}
// Stars, each already a small disc of blur
float stars(vec2 p){
  float s=0.; vec2 g=p*vec2(15.,17.); vec2 i0=floor(g);
  for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ vec2 i=i0+vec2(x,y); vec3 h=hash32(i+13.); if(h.z<.45) continue; float d=length(g-i-.5-(h.xy-.5)*.8)/.17; s+=smoothstep(1.,.8,d)*(.6+.4*smoothstep(.4,.9,d))*(.1+.9*h.x*h.x*h.x); }
  return s;
}
#ifdef BAKE
// The edge of a forest seen small: a soft wall of it, with a spruce standing clear here and there
vec2 rank(float a,float el,float f,float seed,float tall){
  float q=a*f+seed; float i0=floor(q),in_=smoothstep(.16,-.16,el/tall-.30-.34*vnoise(vec2(q*.45,seed))-.16*vnoise(vec2(q*1.7,seed+5.))),lit=.3*in_;
  for(int k=-1;k<=1;k++){ float i=i0+float(k); float r1=hash11(i+seed),r2=hash11(i+seed*3.1),r3=hash11(i+seed*7.7); if(fract(r1*7.3)>.34) continue; float t=tall*(.75+.5*r3); float v=el/t; if(v>1.) continue;
    float whorl=1.-fract(v*(9.+5.*r2)+r1); float w=(.42+.34*r2)*pow(max(1.-v,0.),.8)*(.66+.34*whorl); float d=abs(q-i-.5-(r1-.5)*.7); float e=.10; float m=smoothstep(w+e,w-e,d); if(m>in_){ in_=m; lit=(.4+.6*whorl)*r3; } }
  return vec2(in_,lit);
}
#endif
// Height of a spruce skyline, already softened by the lens
float spruce(float a,float f,float seed,float tall){
  float h=0.; float q=a*f+seed; float i0=floor(q);
  for(int k=-1;k<=1;k++){ float i=i0+float(k); float x=i+.5+(hash11(i+seed)-.5)*.7; float w=.42+.45*hash11(i+seed*3.1); float t=tall*(.45+.75*hash11(i+seed*7.7));
    float d=abs(q-x)/w; h=max(h,t*max(0.,1.-pow(d,.82))); }
  return h;
}
vec3 sky(vec3 d){
  float s=dot(d,uSun); vec2 sh=normalize(uSun.xz); vec2 dh=normalize(d.xz+1e-5); float az=dot(dh,sh);
  float el=d.y; float side=az*.5+.5; float dim=mix(1.,.46,uCold); float night=uSkyK.w;
  vec3 hor=mix(uPal[3],uPal[2],side); vec3 c=mix(hor,uPal[1],smoothstep(.02,.30,el)); c=mix(c,uPal[0],smoothstep(.22,.9,el)); c*=mix(vec3(1.),vec3(.26,.36,.58),uCold*(1.-night));
  // Bright high cloud behind the camera. It is what the film mostly reflects.
  float cl=fbm(vec3(d.x*2.2,d.y*5.,d.z*2.2)+4.); c+=uPal[5]*smoothstep(.40,.68,cl)*smoothstep(.10,.5,el)*(.30+1.1*(1.-side))*mix(1.,.6,uCold);
  float a=atan(dot(dh,vec2(-sh.y,sh.x)),az); float ang=acos(clamp(s,-1.,1.)); vec3 st=sunTint();
  if(night>.3) c+=textureLod(uAur,d,0.).rgb*night+vec3(.8,.9,1.)*stars(vec2(a,el))*.35*night*smoothstep(.03,.2,el);
  c+=st*uSkyK.y*(2.4*exp(-ang*9.)+.85*exp(-ang*mix(3.0,4.2,uCold))*dim);
  float lamps=mix(exp(-ang*3.),.55+.45*exp(-ang*2.),smoothstep(0.,.1,night)); vec3 warm=st*uSkyK.y;
  // Two ranks of spruce with mist lying between them
  #ifdef BAKE
  vec2 fr=rank(a,el-.012,31.,3.,.088); vec3 cf=uPal[6]*dim+warm*(.80*exp(-ang*4.6)+.05); c=mix(c,cf*(.8+.5*fr.y),fr.x*.92);
  float gap=smoothstep(.06,.30,ang); vec2 nr=rank(a,el-.004,13.,11.,.130*mix(.35,1.,gap)*mix(1.,.7,night)*(.55+.9*vnoise(vec2(a*2.3+4.,7.)))); vec3 cn=uPal[7]*dim+uPal[6]*.10*nr.y+warm*(.34*exp(-ang*5.2)+.006); c=mix(c,cn,nr.x);
  c+=mix(uPal[8],uPal[9],.5)*uSkyK.z*lamps*step(.80,hash11(floor(a*26.)+5.))*smoothstep(.45,.1,abs(fract(a*26.)-.5))*smoothstep(.020,.006,abs(el-.018-.03*hash11(floor(a*26.)+2.)))*3.;
  #else
  float hf=mix(.075,.035,night)+spruce(a,23.,3.,.075); float tf=smoothstep(hf+.022,hf-.022,el);
  vec3 cf=uPal[6]*dim+warm*(.80*exp(-ang*4.6)+.05); c=mix(c,cf,tf*.88);
  float gap=smoothstep(.06,.30,ang); float hn=.035+spruce(a,12.5,11.,.24*mix(1.,.55,night))*mix(.35,1.,gap); float tn=smoothstep(hn+.017,hn-.017,el);
  vec3 cn=uPal[7]*dim+warm*(.34*exp(-ang*5.2)+.006); c=mix(c,cn,tn*.95);
  c+=bokeh(vec2(a,el))*mix(st,vec3(1.),smoothstep(0.,.1,night))*uSkyK.z*lamps*smoothstep(.27,.10,el)*smoothstep(-.005,.03,el)*(.15+.85*max(tn,tf*.6));
  #endif
  c=mix(c,mix(mix(uPal[3],uPal[6],.5)*dim,st*uSkyK.y*1.1+.12*min(1.,uKey*.3),exp(-ang*2.6)),.62*exp(-max(el,0.)*34.));
  c+=st*uSkyK.x*smoothstep(.041,.0355,ang);
  return mix(snowFar(d,az),c,smoothstep(-.010,.012,el));
}`;

/** Curtains of light between two altitudes, seen from below. */
export const AURORA = /* glsl */ `
uniform float uTime;
vec3 aurora(vec3 d){
  if(d.y<.015) return vec3(0.); vec3 s=vec3(0.); float t=uTime*.05;
  for(int i=0;i<20;i++){ float h=float(i)/19.; vec2 p=d.xz/(d.y+.10)*(.62+.62*h);
    vec2 w=vec2(fbm3(p*.55+vec2(t,3.)),fbm3(p*.55+vec2(7.,-t)))-.44; vec2 q=p+w*2.6;
    float n=vnoise(vec2(q.y*.9+.3*q.x,q.x*.16+t*.6)+5.); float band=pow(max(0.,1.-abs(n-.5)*5.),3.);
    float rays=.45+.9*vnoise(vec2(q.x*7.,t*3.))*vnoise(vec2(q.x*2.3+4.,t*1.3));
    vec3 col=mix(mix(vec3(.10,1.,.42),vec3(.08,.72,.62),smoothstep(.1,.45,h)),vec3(.62,.16,.86),smoothstep(.35,1.,h));
    s+=col*band*rays*exp(-h*2.3)*smoothstep(0.,.07,h+.02); }
  return s*.42*smoothstep(.015,.10,d.y);
}`;
