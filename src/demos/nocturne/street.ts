import { NOISE } from '../../core/glsl';
import { ATLAS, BLOCK, BLOCKS, COLS, FLOOR0, FLOORH, FLOORS, Group, HALF } from './signs';

/*
 * The street outside, in metres: x across, y up, z away from the window.
 * Walls, road and boards are ray cast; everything that shines is drawn from points.
 */

export const MAX_BOARDS = 30;
export const MAX_LIGHTS = 56;
export const CARS = 6;
export const MEN = 6;
export const FISH = 1.3963; // half angle of the wide view, in radians

const f1 = (v: number) => v.toFixed(3);
/** What a metre of flood water takes out of red, green and blue. */
const MURK = 'vec3(.066,.025,.021)';

export const VIEW = /* glsl */ `
precision highp float; precision highp sampler2D;
${NOISE}
uniform vec3 uEye,uRt,uUp,uFw; uniform vec2 uHalf; uniform float uTime,uH,uPxl,uAspect;
uniform sampler2D uSurf; uniform float uLine; // where the water stands on the window, in image heights
float shore(float x){ float u=clamp(x,0.,1.)*255.; float i=min(floor(u),254.); return uLine+mix(texelFetch(uSurf,ivec2(int(i),0),0).r,texelFetch(uSurf,ivec2(int(i)+1,0),0).r,u-i); }
`;

// ---- Points of light -----------------------------------------------------

export const POINT_VERT = /* glsl */ `
${VIEW}
in vec4 a0,a1,a2; uniform float uK,uD,uFish,uMirror,uStretch,uLod,uArea; uniform vec4 uCar[${CARS}]; uniform float uGain[9],uOn[9];
out vec2 vQ,vN; flat out vec3 vCol; flat out vec4 vI;
void main(){
  vec3 P=a0.xyz; int g=int(a2.y+.5); float seed=a2.z,key=a2.w; float r=a0.w; float gain=uGain[g]*smoothstep(key-.015,key+.015,uOn[g]);
  gl_Position=vec4(2.,2.,2.,1.); vQ=vN=vec2(0.); vCol=vec3(0.); vI=vec4(0.);
  if(g==${Group.Neon}||g==${Group.Panel}){ if(seed>=9.) gain*=.12+.88*step(.42,vnoise(vec2(uTime*7.,3.)))*step(.2,vnoise(vec2(uTime*1.3,8.))); else gain*=.95+.05*sin(uTime*(2.+seed*3.)+seed*40.); }
  else if(g==${Group.Bulb}){ if(seed<1999.) gain*=.25+.95*sq(.5+.5*sin(seed*2.0944-uTime*7.)); else { P.y+=.03*sin(uTime*1.1+P.x*.8); P.z+=.05*sin(uTime*.9+P.x*.6); } }
  else if(g==${Group.Signal}){ float c=mod(uTime,17.); float on=seed<.5?step(9.,c):seed<1.5?step(7.,c)*step(c,9.):step(c,7.); gain*=on; }
  else if(g==${Group.City}) gain*=.75+.35*sin(uTime*(.6+seed*2.5)+seed*50.);
  if(g==${Group.Car}||(g==${Group.Halo}&&key>=100.)){ vec4 c=uCar[int(g==${Group.Car}?key:key-100.)]; gain=uGain[g]*step(0.,seed*c.z)*c.w; P=vec3(c.x+P.x,P.y,c.y-2.12); }
  if(g==${Group.Window}||g==${Group.Panel}) gain*=uArea;
  float under=step(P.y,uH); if(uMirror>.5){ P.y=2.*uH-P.y; gain*=1.-under; }
  if(gain<.004) return;
  vec3 v=P-uEye; vec3 c=vec3(dot(v,uRt),dot(v,uUp),dot(v,uFw)); float len=length(v); vec2 n; float scale;
  if(uFish>.5){ if(c.z<.2) return; n=normalize(c.xy+1e-5)*acos(clamp(c.z/len,-1.,1.))/${FISH}; scale=.5/(len*${FISH}); }
  else { if(c.z<.6) return; if(under>.5&&uMirror<.5) c.xy*=1.27; n=c.xy/(c.z*uHalf); scale=.5/(c.z*uHalf.y); }
  float murk=under>.5&&uMirror<.5?step(.02,uH):0.; float coc=uK*abs(1./len-uD)+murk*.0011*len; float r0=r*scale; float rho=max(sqrt(r0*r0+coc*coc),uPxl*.62);
  // Far fewer points are needed once each has spread wider than the gap to the next
  float l=clamp(log2(rho*uLod/(a1.w*scale)),0.,7.),m=floor(l),fr=l-m; if(a2.x<m) return; float w=exp2(m)*(a2.x<m+.5?1.-fr:1.+fr); if(g==${Group.Halo}||a1.w>50.) w=1.;
  float soft=g==${Group.Halo}?1.:murk*2.; float sy=sqrt(rho*rho+uStretch*uStretch);
  vCol=a1.rgb*gain*w*scale*scale/(3.14159*rho*sy);
  if(under>.5&&uMirror<.5) vCol*=exp(-len*${MURK}*step(.02,uH));
  float e=1.04+uPxl/rho*1.5; if(soft>.5) e=2.; vec2 h=vec2(rho,sy)*e*2.; vec2 at=n+position.xy*h*vec2(1./uAspect,1.);
  if(any(greaterThan(abs(n)-h*vec2(1./uAspect,1.),vec2(1.)))) return;
  vQ=position.xy*e; vN=n; vI=vec4(uPxl/rho,soft,uMirror>.5?-1.:under,rho/uPxl); gl_Position=vec4(at,0.,1.); }`;

export const POINT_FRAG = /* glsl */ `
${VIEW}
in vec2 vQ,vN; flat in vec3 vCol; flat in vec4 vI; uniform float uCat,uFish,uSoftLine; out vec4 o;
void main(){
  float r=length(vQ); vec3 e;
  if(vI.y>1.5) e=vec3(max(exp(-r*r*9.)*3.2+exp(-r*2.6)*1.1-.0062,0.));
  else if(vI.y>.5) e=vec3(max(exp(-r*r*1.9)-.0005*r,0.)*.9);
  else {
    float aa=min(vI.x,.9),big=smoothstep(5.,14.,vI.w); e=smoothstep(vec3(1.+aa),vec3(1.-aa),r*mix(vec3(1.),vec3(.975,1.,1.03),big));
    // The rim is a touch brighter, the lens barrel bites into discs near the corners, and there is dust on the front element
    e*=mix(vec3(1.),vec3(.84,.82,.80)+vec3(.42,.36,.44)*smoothstep(.55,.99,r),big); vec2 k=vN*uCat; e*=mix(1.,smoothstep(1.+aa,1.-aa,length(vQ+k)*(1.-.12*length(k))),big);
    e*=1.-big*.16*vnoise(vQ*5.+vN*3.)-big*.10*smoothstep(.10,.02,abs(length(vQ-vec2(.3,-.2))-.16)); }
  if(vI.z>-.5&&uFish<.5){ vec2 q=gl_FragCoord.xy*uPxl; float s=shore(q.x/uAspect); float w=smoothstep(-uSoftLine,uSoftLine,q.y-s); e*=vI.z>.5?1.-w:w; }
  o=vec4(vCol*e,0.); }`;

// ---- Light falling on walls and road ------------------------------------

export const LIGHTMAP = /* glsl */ `
${VIEW}
in vec2 vUv; out vec4 o; uniform vec4 uLA[${MAX_LIGHTS}],uLC[${MAX_LIGHTS}]; uniform vec3 uAmb;
void main(){
  float k=vUv.y*3.; float tile=min(floor(k),2.); float f=k-tile; float z=(exp(vUv.x*${f1(Math.log(1 + 150 / 8))})-1.)*8.; vec3 p,n;
  if(tile<1.5){ float s=tile*2.-1.; p=vec3(s*${f1(HALF + 0.6)},f*26.,z); n=vec3(-s,0.,0.); } else { p=vec3((f-.5)*${f1(HALF * 2)},0.,z); n=vec3(0.,1.,0.); }
  vec3 c=uAmb*(tile<1.5?.35+.65*f:1.); for(int i=0;i<${MAX_LIGHTS};i++){ vec3 l=uLA[i].xyz-p; float d2=dot(l,l)+uLA[i].w*uLA[i].w; c+=uLC[i].rgb*max(dot(n,l)/sqrt(d2)+.12,0.)/d2; }
  o=vec4(c,1.); }`;

const LIGHTS = /* glsl */ `
uniform sampler2D uLm;
float lz(float z){ return log(1.+max(z,0.)*.125)/${f1(Math.log(1 + 150 / 8))}; }
vec3 wallLight(float s,float z,float y){ return texture(uLm,vec2(lz(z),(s+clamp(y/26.,.02,.98))/3.)).rgb; }
vec3 roadLight(float x,float z){ return texture(uLm,vec2(lz(z),(2.+clamp(x/${f1(HALF * 2)}+.5,.02,.98))/3.)).rgb; }
float caustic(vec2 q,float t){ vec2 p=mod(q*1.9,6.2831853)-250.,i=p; float c=1.; for(int n=0;n<4;n++){ float k=t*(1.-3.5/float(n+1)); i=p+vec2(cos(k-i.x)+sin(k+i.y),sin(k-i.y)+cos(k+i.x)); c+=1./length(vec2(p.x/(sin(i.x+k)/.005),p.y/(cos(i.y+k)/.005))); } c=1.17-pow(c/4.,1.4); return min(pow(abs(c),8.),2.5); }
`;
export { LIGHTS };

// ---- The street ----------------------------------------------------------

export const STREET = /* glsl */ `
${VIEW}${LIGHTS}
in vec2 vUv; out vec4 o;
uniform vec4 uB[${BLOCKS * 2}],uBAt[${MAX_BOARDS}],uBDim[${MAX_BOARDS}],uBInk[${MAX_BOARDS}],uBFace[${MAX_BOARDS}],uCar[${CARS}],uMan[${MEN}];
uniform sampler2D uWin,uAtlas,uMir,uPano; uniform float uFish,uEmit,uOnW,uOnS,uRain,uMist,uSoftLine,uGale; uniform vec3 uSkyA,uSkyB,uMistCol;
const float BW=${f1(BLOCK)},HW=${f1(HALF)},KERB=4.7;
float gMurk=0.; // how far the water spreads what is seen through it, in radians

struct Hit{ float t; int kind; int i; float s; vec3 p; vec2 q; };
float band(float x,float h,float f){ return smoothstep(-f,f,h-abs(x)); }

// Walk the canyon one building at a time. Buildings step in and out, so there are corners to hit as well.
void walls(vec3 o_,vec3 d,inout Hit h){
  float s=d.x>0.?1.:0.,sg=s*2.-1.,dz=max(d.z,1e-4),ax=max(abs(d.x),1e-5);
  for(int i=0;i<${BLOCKS};i++){
    float t0=max((float(i)*BW-o_.z)/dz,0.),t1=(float(i+1)*BW-o_.z)/dz; if(t0>h.t) break; if(t1<0.) continue; vec4 b=uB[int(s)*${BLOCKS}+i]; float X=HW+b.x;
    if(i>0&&sg*o_.x+ax*t0>X&&o_.y+d.y*t0<b.y){ h=Hit(t0,3,i,s,o_+d*t0,vec2(0.)); return; }
    float t=(X-sg*o_.x)/ax; if(t>=t0&&t<t1&&t<h.t&&o_.y+d.y*t<b.y){ h=Hit(t,2,i,s,o_+d*t,vec2(0.)); return; } }
}

vec3 wall(Hit h,vec3 d,float emit){
  vec3 p=h.p; vec4 b=uB[int(h.s)*${BLOCKS}+h.i]; float u=p.z-float(h.i)*BW,y=p.y; float fy=h.t*(uPxl*uHalf.y*2.+gMurk),fz=fy/max(abs(d.x),.03);
  vec3 L=wallLight(h.s,p.z,y); vec3 tone=b.w<.3?vec3(.30,.29,.27):b.w<.55?vec3(.20,.17,.15):b.w<.8?vec3(.13,.075,.055):vec3(.15,.17,.19);
  float dirt=.65+.35*fbm3(vec2(u*1.1+float(h.i)*7.,y*.18))+.18*(vnoise(vec2(u*5.,y*.4))-.5); vec3 alb=tone*dirt;
  if(h.kind==3){ alb*=.8; return alb*(L*.8+wallLight(1.-h.s,p.z,y)*.25); }
  // Tiles and panel joints, until they are too fine to see
  float fine=smoothstep(.06,.015,fy); vec2 j=abs(fract(vec2(u/.45,y/.3))-.5); alb*=1.-.28*fine*max(smoothstep(.46,.49,j.x)*smoothstep(.10,.03,fz),smoothstep(.44,.48,j.y));
  alb*=1.-.35*smoothstep(.12,.0,abs(fract((y-${f1(FLOOR0)})/${f1(FLOORH)}+.06)-.06)*${f1(FLOORH)});
  vec3 c=alb*L; vec3 gl=wallLight(1.-h.s,p.z+3.,y)*.09+uSkyB*.12;
  if(y>${f1(FLOOR0)}){
    vec2 g=vec2(u/${f1(BLOCK / COLS)},(y-${f1(FLOOR0)})/${f1(FLOORH)}); vec2 f=fract(g); ivec2 k=ivec2(floor(g));
    if(k.y<${FLOORS}&&y+1.<b.y){
      float hw=b.z<.5?.34:.44,hh=b.z<.5?.24:.31; float rim=band(f.x-.5,hw+.035,fz/1.5)*band(f.y-.58,hh+.025,fy/3.1),in_=band(f.x-.5,hw,fz/1.5)*band(f.y-.58,hh,fy/3.1); c=mix(c,vec3(.10)*L+.002,rim);
      vec4 w=texelFetch(uWin,ivec2(h.i*8+k.x,int(h.s)*16+k.y),0); float on=step(.002,w.a)*smoothstep(w.a-.015,w.a+.015,uOnW);
      vec3 room=gl+pow(clamp(1.-abs(d.x),0.,1.),4.)*wallLight(1.-h.s,p.z+8.,y)*.30;
      if(on>.01&&emit>0.){
        // A room behind the glass: find which of its walls the ray reaches
        vec3 q=vec3((f.x-.5)*1.5,(f.y-.55)*3.1,0.),r=vec3(d.z,d.y,max(abs(d.x),.02)); vec3 lo=vec3(-1.6,-1.45,0.),hi=vec3(1.6,1.25,3.4); vec3 tt=abs((mix(lo,hi,step(0.,r))-q)/(abs(r)+1e-4)); float t=min(tt.x,min(tt.y,tt.z)); vec3 a=q+r*t;
        float lamp=1./(1.+dot(a-vec3(0.,.95,1.5),a-vec3(0.,.95,1.5))*.55); float up=tt.y<=t&&r.y>0.?1.35:1.; float pic=tt.z<=t?1.-.55*step(abs(a.x-.3),.45)*step(abs(a.y-.1),.35):1.; float cloth=(.45+.55*vnoise(vec2(f.x*30.+.6*sin(f.y*2.),float(k.y)*5.)))*(.30+1.15*exp(-sq((f.x-.46)*3.4)-sq((f.y-.72)*3.6))); // folds, and the lamp behind them
        float blind=hash12(vec2(k)+float(h.i)*13.+h.s*7.); float drape=blind<.35?1.:smoothstep(.26,.30,abs(f.x-.5)); vec3 lit=w.rgb*(.18+1.5*lamp)*up*pic; lit=mix(lit,w.rgb*.80*cloth,drape*.88); room+=lit*emit*on*(1.-.8*band(f.x-.5,.016,fz/1.5)); }
      c=mix(c,room,in_); 
      // Air conditioners hang under some of the windows
      if(b.z<.5&&hash12(vec2(k)*3.1+float(h.i))<.4){ vec2 a=vec2((f.x-.5)*1.5,(f.y-.16)*3.1); float m=band(a.x,.40,fz)*band(a.y,.27,fy); vec3 ac=vec3(.34)*L*(.75+.4*a.y/.27); ac*=1.-.6*smoothstep(.02,-.02,length(a+vec2(.1,0.))-.2)*(.6+.4*step(.5,fract(a.y*22.))); c=mix(c,ac,m); } }
  } else {
    vec4 w=texelFetch(uWin,ivec2(h.i*8,int(h.s)*16+15),0); float on=step(.02,w.r+w.b)*smoothstep(w.a-.015,w.a+.015,uOnW); float pane=band(u-BW*.5,BW*.5-.35,fz)*band(y-1.65,1.5,fy);
    vec3 shut=vec3(.16,.165,.17)*L*(.72+.35*smoothstep(.2,.8,abs(fract(y*7.)-.5)*2.)*fine+.12); vec3 shop=gl;
    vec3 q=vec3(u,y,0.),r=vec3(d.z,d.y,max(abs(d.x),.02)); vec3 lo=vec3(0.,0.,0.),hi=vec3(BW,3.2,4.2); vec3 tt=abs((mix(lo,hi,step(0.,r))-q)/(abs(r)+1e-4)); float t=min(tt.x,min(tt.y,tt.z)); vec3 a=q+r*t;
    bool flat_=tt.y<=t+1e-4; vec2 sh=vec2(a.x+a.z,a.y); float near=smoothstep(.10,.02,fy);
    float lampY=exp(-sq((fract(a.x*.42)-.5)*5.5))*exp(-sq((fract(a.z*.45)-.5)*5.5)); vec3 look_=w.rgb*(flat_?(r.y>0.?.40+3.2*lampY:.22+.25*lampY):.62*(.55+.45*smoothstep(0.,3.,a.y)));
    float trade=hash11(float(h.i)*5.31+h.s*2.7); if(trade>.45&&trade<.8){ // somewhere to eat: timber, low lamps, a curtain over the door
      look_=w.rgb*vec3(1.,.72,.48)*(flat_?.30:.30+.30*smoothstep(.2,.8,fract(sh.x*3.))*step(1.0,a.y)+.20*step(a.y,1.0)); vec2 l=vec2(fract(u/1.5+.25)-.5,(y-2.35)*.9); look_+=w.rgb*(1.6*smoothstep(.13,.09,length(l*vec2(1.5,1.)))+.55*exp(-dot(l,l)*16.));
      float cloth=step(1.75,y)*step(y,2.75)*step(abs(u-6.2),1.35); look_=mix(look_,mix(vec3(.55,.03,.02),vec3(.05,.08,.22),step(.62,trade))*(w.rgb*.75+L*.6)*(.75+.25*sin(u*9.))*(1.-.6*smoothstep(.47,.5,abs(fract((u-4.85)/.675)-.5))),cloth); }
    else if(trade>=.8){ look_*=1.15; if(!flat_){ vec2 id=floor(sh*vec2(.8,.5)); look_*=mix(vec3(1.),.35+1.1*hash32(id+float(h.i)),.7*step(abs(fract(sh.x*.8)-.5),.36)*step(abs(fract(sh.y*.5)-.5),.40)); } }
    else if(!flat_&&a.y<2.4){ vec2 id=floor(vec2(sh.x*5.5,a.y*2.1)); vec2 c2=fract(vec2(sh.x*5.5,a.y*2.1)); vec3 k=hash32(id+float(h.i)*3.); float e=.04+gMurk*h.t*4.,e2=e*.5,top=.45+.45*k.x; float item=smoothstep(.06-e,.06+e,c2.x)*smoothstep(.94+e,.94-e,c2.x)*smoothstep(.10-e2,.10+e2,c2.y)*smoothstep(top+e2,top-e2,c2.y); vec3 hue=mix(vec3(.6),hash32(id*1.7+5.),.45); look_*=mix(1.,mix(.18,1.15,item),near)*mix(vec3(1.),mix(vec3(1.),hue*1.6,item),near); }
    shop+=look_*1.25*emit*on; float bars=max(band(fract(u/1.5)-.5,.03,fz/1.5),band(y-2.5,.04,fy)); shop=mix(shop,vec3(.03)*L,bars*.85);
    c=mix(c*.6,on>.01?shop:shut,pane);
    float aw=band(y-3.65,.42,fy); vec3 cloth=mix(tone*1.4,vec3(.55,.05,.04),step(.45,b.z)*step(b.z,.8)); cloth=mix(cloth,vec3(.6,.56,.5),step(.5,fract(u*1.1))*step(.8,b.z)); c=mix(c,cloth*(L+w.rgb*.55*on*smoothstep(4.05,3.25,y)),aw); }
  return c; }

float rbox(vec3 p,vec3 b,float r){ vec3 q=abs(p)-b+r; return length(max(q,0.))+min(max(q.x,max(q.y,q.z)),0.)-r; }
float car(vec3 p){ p.x=abs(p.x); float bow=sq(p.z/2.15); vec3 a_=p-vec3(0.,.62-.05*bow,0.); a_.x+=.10*bow*bow; a_.y+=.035*sq(p.x/.85)*step(0.,a_.y); float a=rbox(a_,vec3(.88,.33,2.16),.20);
  vec3 q=p-vec3(0.,1.05,.14); float up=smoothstep(-.12,.46,q.y); q.x*=1.+.30*up; q.z*=1.+.62*up; q.y+=.05*sq(q.z); float b=rbox(q,vec3(.78,.43,1.46),.26)*.78; float h=clamp(.5+.5*(b-a)/.10,0.,1.); float d=mix(b,a,h)-.10*h*(1.-h);
  vec2 wh=vec2(length(vec2(p.y-.34,abs(p.z)-1.34)),p.x-.80); d=max(d,-max(wh.x-.39,-(p.x-.70))); vec2 w=vec2(wh.x-.32,abs(wh.y+.02)-.10); return min(d,length(max(w,0.))+min(max(w.x,w.y),0.)-.02); }
vec3 pano(vec3 v,float lod){ vec3 c=vec3(dot(v,uRt),dot(v,uUp),abs(dot(v,uFw))+.02); vec2 n=normalize(c.xy+1e-5)*acos(clamp(c.z/length(c),-1.,1.))/${FISH}; return textureLod(uPano,n*.5+.5,lod).rgb; }

vec3 skyCol(vec3 d){ float k=smoothstep(-.02,.75,d.y); vec3 c=mix(uSkyA,uSkyB,pow(k,.55)); return c*(.72+.55*fbm(vec2(d.x,d.y*2.4)/(d.y+.35)*1.6+uTime*.004)); }

vec2 rings(vec2 p,float t){ vec2 g=vec2(0.); for(int k=0;k<3;k++){ vec2 i=floor(p),f=fract(p)-.5; vec3 h=hash32(i+float(k)*37.); float T=fract(t*(.8+.4*h.x)+h.z); vec2 q=f-(h.xy-.5)*.4; float r=length(q),R=T*.42; g+=q/max(r,1e-3)*exp(-sq((r-R)*30.))*(1.-T)*sin((r-R)*70.)*step(h.y,uRain*1.3); p=p*1.41+11.3; } return g; }

// The wet road, or the surface of the flood
vec3 floor_(Hit h,vec3 d,float flood){
  vec3 p=h.p; float ax=abs(p.x),fy=h.t*uPxl*uHalf.y*2./max(-d.y,.02); vec3 L=roadLight(p.x,p.z); float walk=smoothstep(KERB,KERB+.03,ax);
  float n=fbm(p.xz*vec2(.55,.30)+3.7); float pud=smoothstep(.47,.60,n+.16*smoothstep(KERB-1.3,KERB-.1,ax)*(1.-walk)-.08*walk); pud=mix(pud*(.35+.65*uRain),1.,flood);
  float near=smoothstep(.12,.02,fy); vec3 alb=mix(vec3(.030,.031,.034)*(.7+.6*mix(.5,vnoise(p.xz*46.),near)),vec3(.075,.072,.068)*(1.-.35*smoothstep(.46,.49,max(abs(fract(p.x/.6)-.5),abs(fract(p.z/.6)-.5)))*near),walk);
  float paint=max(band(p.z-13.2,1.7,fy)*band(fract(p.x/1.05)-.5,.24,.03)*step(ax,KERB-.35),band(ax-.0,.07,.02)*step(.45,fract(p.z/7.))*step(16.,p.z)); paint*=.55+.45*vnoise(p.xz*9.); alb=mix(alb,vec3(.34),paint*(1.-walk)); alb=mix(alb,vec3(.16),band(ax-KERB,.09,.02));
  vec2 g=vec2(vnoise(p.xz*vec2(3.1,1.4)+uTime*.4)-.5,vnoise(p.zx*vec2(1.7,3.3)-uTime*.33)-.5)*.045*pud; g+=rings(p.xz*2.6,uTime)*.09*pud*near; g+=(vec2(vnoise(p.xz*31.),vnoise(p.xz*31.+9.))-.5)*.16*(1.-pud)*near;
  if(flood>0.){ vec2 w=vec2(0.); vec2 q=p.xz*.9; float a=.5; for(int i=0;i<4;i++){ w+=a*(vec2(vnoise(q+uTime*vec2(.5,.35)),vnoise(q.yx*1.1-uTime*vec2(.4,.55)+7.))-.5); q=ROT2*q*1.9; a*=.6; } g+=w*flood*.10*(1.+uGale)/(1.+fy*3.); }
  float cs=clamp(-d.y,.015,1.); float F=.02+.98*pow(1.-cs,5.); F*=mix(.55,1.,pud); float rough=mix(1.,.10,pud);
  vec3 R=vec3(0.); float j=ign(gl_FragCoord.xy); vec2 bend=g*vec2(.55,1.6)*(.35+3./(3.+h.t)); 
  for(int i=0;i<9;i++){ float a=(float(i)+j)/9.*2.-1.; vec2 e=vec2((hash11(float(i)+j*7.)-.5)*.012*rough,a*abs(a)*(.015+.105*rough)); R+=textureLod(uMir,clamp(vUv+bend+e,.002,.998),rough*2.).rgb; } R/=9.;
  // Walls standing in the reflection
  vec3 r=normalize(vec3(d.x+g.x,-d.y+abs(g.y)*.5,d.z)); Hit w=Hit(200.,0,0,0.,vec3(0.),vec2(0.)); walls(p,r,w); if(w.kind>0) R+=wallLight(w.s,w.p.z,w.p.y)*.10; else R+=skyCol(r);
  vec3 c=alb*L*(1.-.5*pud)*(1.-flood)+R*F; c+=flood*(1.-F)*(vec3(.004,.022,.026)+L*vec3(.02,.06,.06));
  return c; }

float cap(vec2 p,vec2 a,vec2 b,float r0,float r1){ vec2 pa=p-a,ba=b-a; float t=clamp(dot(pa,ba)/dot(ba,ba),0.,1.); return length(pa-ba*t)-mix(r0,r1,t); }
vec4 man(vec2 q,vec4 m){
  float st=sin(uTime*3.6*m.z+m.w*9.); float d=length((q-vec2(.01*st,1.585))*vec2(1.12,.92))-.105; d=min(d,cap(q,vec2(0.,1.36),vec2(0.,1.50),.07,.055));
  // A coat: shoulders, a waist, a hem that swings
  { float y=clamp((q.y-.62)/.78,0.,1.); float w=mix(.235+.02*st*sign(q.x),.175,smoothstep(0.,.45,y)); w=mix(w,.225,smoothstep(.55,.88,y)); w*=1.-.45*smoothstep(.90,1.03,y); d=min(d,max(abs(q.x)-w,abs(q.y-1.02)-.41)*.9); }
  for(int s=0;s<2;s++){ float k=s==0?1.:-1.; vec2 foot=vec2(.075*k+.035*st*k,.06+.05*max(st*k,0.)); d=min(d,cap(q,vec2(.075*k,.68),foot,.072,.045)); d=min(d,length((q-foot-vec2(0.,-.03))*vec2(1.,1.5))-.062); }
  d=min(d,min(cap(q,vec2(.20,1.33),vec2(.27,1.08),.055,.048),cap(q,vec2(.27,1.08),vec2(.11,1.22),.048,.036))); d=min(d,cap(q,vec2(-.205,1.32),vec2(-.25-.04*st,.86),.055,.036));
  if(m.w>.5) d=min(d,max(abs(q.x+.30+.04*st)-.10,abs(q.y-.74)-.13)); // a bag
  d=min(d,max(abs(q.x-.10)-.008,abs(q.y-1.62)-.40)); vec2 u=q-vec2(.10,1.74); float R=.64; float dome=max(length(u*vec2(1.,1.30))-R,-u.y-.015+.028*abs(sin(u.x*11.))); return vec4(d,dome,u); }

vec3 above(vec3 o_,vec3 d,float emit){
  Hit h=Hit(1e4,0,0,0.,vec3(0.),vec2(0.)); float flood=smoothstep(.02,.5,uH);
  if(d.y<0.){ float t=(uH-o_.y)/d.y; h=Hit(t,1,0,0.,o_+d*t,vec2(0.)); }
  walls(o_,d,h); if(h.p.z>${f1(BLOCK * BLOCKS)}&&h.kind==1) h.t=min(h.t,1e3);
  // Boards hang in planes facing us
  int bi=-1; if(emit>=0.) for(int i=0;i<${MAX_BOARDS};i++){ vec4 a=uBAt[i]; float t=(a.z-a.w-o_.z)/d.z; if(t<=0.||t>h.t) continue; vec2 q=o_.xy+d.xy*t-a.xy; if(all(lessThan(abs(q),uBDim[i].xy))&&a.y+q.y>uH){ h=Hit(t,4,i,0.,o_+d*t,q); } }
  vec3 c;
  if(h.kind==0) c=skyCol(d); else if(h.kind==1) c=floor_(h,d,flood); else if(h.kind<4) c=wall(h,d,max(emit,0.));
  else {
    vec4 b=uBDim[h.i]; vec2 uv=h.q/b.xy*.5+.5; vec2 t=vec2(mod(b.z,${ATLAS}.),floor(b.z/${ATLAS}.)); vec2 at=(t+vec2(uv.x,1.-uv.y)*.98+.01)/${ATLAS}.; at.y=1.-at.y; vec3 k=texture(uAtlas,at).rgb; vec4 ink=uBInk[h.i],face=uBFace[h.i]; float on=smoothstep(ink.w-.015,ink.w+.015,uOnS); vec3 L=roadLight(h.p.x,h.p.z)*.6+wallLight(step(0.,h.p.x),h.p.z,h.p.y)*.4;
    vec2 e=b.xy-abs(h.q); float frame=smoothstep(.07,.05,min(e.x,e.y));
    if(b.w>.5){ float glow=.78+.22*sin(uv.y*9.+1.)*sin(uv.x*5.); c=mix(face.rgb*glow,ink.rgb*.8,k.r)*1.15*emit*on+vec3(.25)*L*.5; c=mix(c,vec3(.05)*L+.004,frame); }
    else { c=vec3(.028,.027,.030)*(L*2.+.15); c+=(ink.rgb*k.g*1.5+face.rgb*k.b*1.1*face.w)*on*(.25+.75*emit)+vec3(.05)*k.r; c+=vec3(.16)*frame*L; } }
  // The gate, the lamp posts
  { float t=(38.05-o_.z)/d.z; if(t>0.&&t<h.t){ vec3 p=o_+d*t; float f=t*uPxl; float m=max(band(abs(p.x)-5.35,.17,f)*step(p.y,8.95),max(band(p.y-8.85,.10,f),band(p.y-6.55,.07,f))*step(abs(p.x),5.5)); if(p.y>uH) c=mix(c,vec3(.14)*(roadLight(p.x,37.)+.02)*(.6+.8*step(0.,p.x)*.5),m); } }
  for(int i=0;i<4;i++) for(int s=0;s<2;s++){ float z=17.*float(i+1)+(s==1?8.:0.),t=(z-o_.z)/d.z; if(t>h.t) continue; vec3 p=o_+d*t; if(p.y<uH) continue; float k=s==1?1.:-1.,f=t*uPxl; float m=max(band(p.x-k*4.85,.055,f)*step(p.y,7.15),band(p.y-7.16,.035,f)*step(abs(p.x-k*4.5),.40)); c=mix(c,vec3(.10)*(wallLight(float(s),z,p.y)+.03),m); }
  if(emit>0.&&uH<.3) for(int i=0;i<${CARS};i++){
    vec4 k=uCar[i]; if(k.w<.01||k.y-3.>h.t) continue; vec3 oc=o_-vec3(k.x,.8,k.y); float b=dot(oc,d),q=b*b-dot(oc,oc)+5.8; if(q<0.) continue; float t=-b-sqrt(q),e=-b+sqrt(q); if(e<0.) continue; bool hit=false; for(int n=0;n<34;n++){ float w=car(o_+d*t-vec3(k.x,0.,k.y)); if(w<.004*(1.+t*.05)){ hit=true; break; } t+=w; if(t>e) break; } if(!hit||t>h.t+2.4) continue;
    vec3 p=o_+d*t,l=p-vec3(k.x,0.,k.y); vec2 z=vec2(.012,-.012); vec3 n=normalize(z.xyy*car(l+z.xyy)+z.yyx*car(l+z.yyx)+z.yxy*car(l+z.yxy)+z.xxx*car(l+z.xxx)); vec3 L=roadLight(p.x,p.z); vec3 r=reflect(d,n); float F=.05+.95*pow(1.-clamp(dot(-d,n),0.,1.),5.);
    vec3 paint=.5+.5*cos(vec3(0.,2.1,4.2)+float(i)*2.4); float glass=smoothstep(.93,.97,l.y)*smoothstep(1.40,1.36,l.y); vec3 a=mix(paint*paint*.16+.02,vec3(.006),glass); c=a*(L*(.6+.4*n.y)+uSkyB*.3)+pano(r,2.5)*(F*.9+.05)+L*.05*(n.y*.5+.5);
    if(n.z<-.4){ float pl=band(l.x,.23,.01)*band(l.y-.52,.055,.01); c+=vec3(.55,.55,.48)*pl*.25; float la=band(abs(l.x)-.66,.17,.015)*band(l.y-(k.z>0.?.72:.86),.075,.015); c+=(k.z>0.?vec3(.5,.55,.6):vec3(.45,.012,.008))*la*k.w*1.5; } float tyre=step(length(vec2(l.y-.34,abs(l.z)-1.34)),.36)*step(.70,abs(l.x)); c=mix(c,vec3(.012)*(L+.1)+L*.03*step(length(vec2(l.y-.34,abs(l.z)-1.34)),.20),tyre); c*=smoothstep(.02,.30,l.y); h.t=t; h.kind=5; }
  if(emit>0.&&uH<.3) for(int i=0;i<${MEN};i++){ vec4 m=uMan[i]; float t=(m.y-o_.z)/d.z; if(t<0.||t>h.t) continue; vec3 p=o_+d*t; vec2 q=vec2(p.x-m.x,p.y-.02); if(abs(q.x)>.9||q.y>2.6) continue; vec4 k=man(q,m); float f=t*uPxl*.9; vec3 L=roadLight(p.x,p.z); float body=smoothstep(f,-f,k.x);
    vec3 L2=wallLight(step(0.,p.x),p.z,3.); float way=-sign(p.x); float side=smoothstep(-.20,.22,q.x*way); vec3 coat=mix(vec3(.10,.11,.15),vec3(.30,.22,.15),step(.5,hash11(float(i)*3.7+1.)))*(.8+.4*vnoise(q*vec2(24.,7.)));
    c=mix(c,coat*(L*.8+L2*(.25+1.9*side*side)+.006)+smoothstep(.03,.0,-k.x)*side*L2*.7,body);
    float dome=smoothstep(f,-f,k.y); vec2 u=k.zw/.64*vec2(1.,1.30); vec3 n=vec3(u,-sqrt(max(1.-dot(u,u),0.))); float seam=smoothstep(.10,.0,abs(fract(atan(u.x,u.y+.25)*2.6)-.5)*(.4+u.y)); bool clear_=i%3==1; vec3 hue=i%3==0?vec3(.80,.04,.035):clear_?vec3(.62,.68,.72):vec3(.075,.085,.13);
    float a=max(dot(n,normalize(vec3(way,.55,-.35))),0.),b=max(dot(n,normalize(vec3(-way,.25,-.2))),0.); vec3 um=hue*(L2*(.25+2.4*a)+L*(.25+.8*b)+.004)*(1.-.35*seam); um+=(L2*1.6+L*.4)*pow(a,18.)*.9+L2*.5*step(.90,vnoise(u*46.))*a; // rain beading on it
    c=mix(c,um,dome*(clear_?.55+.35*seam:1.)); }
  float far=min(h.t,220.); vec3 mist=uMistCol+roadLight(0.,min(far,140.)*.7)*.12; return mix(c,mist,1.-exp(-far*uMist)); }

// Below the waterline: the same street, seen through what now fills it
vec3 below(vec3 o_,vec3 d){
  d=refract(d,-uFw,1./1.33); Hit h=Hit(1e4,0,0,0.,vec3(0.),vec2(0.)); float t=((d.y<0.?0.:uH)-o_.y+(d.y<0.?.0:0.))/(abs(d.y)<1e-4?1e-4:d.y); if(t>0.) h=Hit(t,d.y<0.?1:6,0,0.,o_+d*t,vec2(0.)); walls(o_,d,h); vec3 p=o_+d*min(h.t,150.); vec3 c,ext=${MURK}; float ca=caustic(p.xz*.42+p.y*.2,uTime*.55);
  if(h.kind==1){ float ax=abs(p.x); vec3 alb=mix(vec3(.10,.10,.095),vec3(.17,.16,.145),smoothstep(KERB,KERB+.05,ax)); alb=mix(alb,vec3(.5),smoothstep(14.7,12.6,p.z)*smoothstep(11.4,11.8,p.z)*band(fract(p.x/1.05)-.5,.24,.10)*step(ax,KERB-.35)*.7); alb*=.7+.6*fbm3(p.xz*1.7); c=alb*(roadLight(p.x,p.z)+.02)*(.45+1.5*ca); }
  else if(h.kind==2||h.kind==3){
    gMurk=.009; c=wall(h,d,1.)*(.55+1.1*ca); gMurk=0.;
    // Light from a window fades out toward the corner of the house in front of it
    if(h.i>0&&h.kind==2){ float t0=(float(h.i)*BW-o_.z)/max(d.z,1e-4); if(t0>0.) c*=mix(.2,1.,smoothstep(0.,.024*t0,HW+uB[int(h.s)*${BLOCKS}+h.i-1].x-sign(d.x)*(o_.x+d.x*t0))); } }
  else { // the surface from underneath: a mirror that will not hold still
    vec2 w=vec2(vnoise(p.xz*.8+uTime*.5),vnoise(p.zx*.9-uTime*.4))-.5; vec3 r=normalize(vec3(d.x+w.x*.3,-abs(d.y)-.05,d.z+w.y*.3)); float t2=uH/max(-r.y,.03); vec3 q=p+r*t2; c=roadLight(clamp(q.x,-HW,HW),q.z)*.22+wallLight(step(0.,d.x),p.z,uH+2.)*(.05+.35*smoothstep(.55,.9,fbm3(p.xz*1.3+uTime*.4))); c+=roadLight(p.x,p.z)*pow(ca,2.)*.35; }
  if(uH>1.) for(int i=0;i<${CARS};i++){ vec4 k=uCar[i]; if(k.w<.01) continue; vec3 oc=o_-vec3(k.x,.8,k.y); float b=dot(oc,d),q=b*b-dot(oc,oc)+5.8; if(q<0.) continue; float s=-b-sqrt(q),e=-b+sqrt(q); if(e<0.) continue; // How closely a ray passes the car decides how much of it shows: water has no sharp silhouettes
    float miss=1.,at=s; for(int n=0;n<30;n++){ float w=car(o_+d*s-vec3(k.x,0.,k.y)); float g=max(w-.006,0.)/(max(s,1.)*.011); if(g<miss){ miss=g; at=s; } if(g<=0.) break; s+=w; if(s>e) break; } float show=1.-smoothstep(0.,1.,miss); s=at; if(show<.01||s>h.t+1.) continue;
    vec3 m=o_+d*s,l=m-vec3(k.x,0.,k.y); vec2 z=vec2(.012,-.012); vec3 n=normalize(z.xyy*car(l+z.xyy)+z.yyx*car(l+z.yyx)+z.yxy*car(l+z.yxy)+z.xxx*car(l+z.xxx)); vec3 L=roadLight(m.x,m.z); vec3 paint=.5+.5*cos(vec3(0.,2.1,4.2)+float(i)*2.4); vec3 body=(paint*paint*.35+.05)*(L+.02)*(.3+.7*max(n.y,0.))*(.5+1.3*caustic(m.xz*.42,uTime*.55))+L*.08*(1.-clamp(dot(-d,n),0.,1.));
    float t0=min(h.t,60.),t1=mix(t0,s,show); c=mix(c*exp(-t0*ext),body*exp(-s*ext),show)*exp(t1*ext); h.t=t1; }
  float far=min(h.t,60.); vec3 thru=exp(-far*ext); vec3 glow=vec3(0.); float reach=min(far,30.);
  for(int i=0;i<6;i++){ float a=(float(i)+.5)/6.,s=a*a*reach; vec3 q=o_+d*s; float up=clamp(q.y/max(uH,.1),0.,1.); glow+=(roadLight(q.x,q.z)*(.35+.65*up)+wallLight(step(0.,d.x),q.z,q.y+4.)*.35*up)*exp(-s*ext)*a*reach; } glow*=.021;
  // Neon comes down through the ripples in shafts, each the colour of whatever hangs above it.
  // Shafts are parallel, so all that matters is the angle at which we look past them.
  const vec3 l=vec3(.296,-.946,-.133); vec3 e=normalize(cross(l,uFw)); float turn=atan(dot(d,e),-dot(d,cross(l,e)));
  for(int i=0;i<4;i++){ float k=float(i),s=2.6+k*k*1.9; vec3 q=o_+d*s; float dep=max(uH-q.y,0.); vec2 at=q.xz+l.xz/l.y*dep; float f=17.+k*9.; float b=vnoise(vec2(turn*f+uTime*(.16-.05*k)+k*17.,uTime*.22+k*5.))*.65+vnoise(vec2(turn*f*2.7-uTime*.21,k*9.+uTime*.3))*.35; b=smoothstep(.53,.80,b); b*=b; vec3 hue=roadLight(at.x*1.5,at.y+1.5); hue=max(mix(vec3(dot(hue,vec3(.3,.5,.2))),hue,2.8),0.); glow+=hue*b*exp(-s*ext)*(exp(-dep*(1.05-.10*k))*1.9+exp(-dep*.55)*.34)*smoothstep(0.,.10,dep)*smoothstep(s-1.5,s+1.5,far+1.)*(1.55-.20*k); }
  return c*thru*2.3+glow*vec3(.86,1.,1.04)+vec3(.0016,.015,.021)*(1.-exp(-far*.07)); }

void main(){
  vec2 n=vUv*2.-1.; vec3 d; if(uFish>.5){ float r=length(n)*${FISH}; if(r>1.45){ o=vec4(0.,0.,0.,1.); return; } vec2 a=normalize(n+1e-5)*sin(r); d=normalize(uRt*a.x+uUp*a.y+uFw*cos(r)); } else d=normalize(uFw+uRt*n.x*uHalf.x+uUp*n.y*uHalf.y);
  vec3 c; if(uFish>.5||uLine<-.4) c=above(uEye,d,uFish>.5?-1.:uEmit); else { float s=shore(vUv.x); float w=smoothstep(-uSoftLine,uSoftLine,vUv.y-s); c=vec3(0.); if(w>.001) c+=above(uEye,d,uEmit)*w; if(w<.999) c+=below(uEye,d)*(1.-w); }
  o=vec4(min(max(c,vec3(0.)),vec3(60.)),1.); }`;
