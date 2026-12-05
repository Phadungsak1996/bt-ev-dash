// Simulated Wuling Porta EV + cheap USB ELM327 v1.5, built from what the real van showed:
//  - CAN 11-bit 500k; module 7E3 answers at 7EB; Mode 01 support 0100=80000011, 0120=80018001, 0140=80000000
//  - 22F190 -> negative response 7F 22 31; ATRV 13.5 V in READY
//  - lots of broadcast IDs (84 heard); SOC on 29B bytes 1-2 / 10 (84.5 at dashboard 85 %)
//  - an unfiltered ATMA overflows the cheap adapter, so only part of the bus is seen at once
// From the van while driving (5 Dec, dashboard 84 %): SOC on 36A byte 1 (also byte 4), battery temp on 289 bytes 1/2/4
// (value-40, 0x4B = 35 °C), pack voltage 29A bytes 0-1 /10, cells on 5A0-5BB (slot nibble + 12-bit mV), 29B = max/min cell.
// Test-only extras: motor temp on 3B0 byte 2, a constant byte equal to the outside temperature, counters and noise.
(function(){
  const T0=Date.now(), el=()=> (Date.now()-T0)/1000;
  const car={
    soc:()=>84.4-el()*0.005,
    batT:()=>35+el()*0.05,     // slow warm-up (35 °C seen on the van)
    motT:()=>el()<30?28.5:28.5+(el()-30)*0.6, // at outside temp while parked, then heats fast once driving
  };
  const real=['4CA','0E1','140','141','155','165','16C','16E','1E5','271','279','287','289','29A','29B','29E','2AE','348','34A','36A','36D','36E','4C6','4D5','53D','602','3B0','5A1','5A2','5A3','5AD','5AE','5AF','5B0','5B1','5B2','5B3','5B4','5B5','5B6','5B7','5B8','5BB'];
  const ids=real.slice();
  let seed=7;const rnd=()=>{seed=(seed*1103515245+12345)&0x7fffffff;return seed/0x7fffffff;};
  while(ids.length<84){const id=(0x100+Math.floor(rnd()*0x600)).toString(16).toUpperCase().padStart(3,'0');if(!ids.includes(id))ids.push(id);}
  const constBytes={};ids.forEach(id=>constBytes[id]=Array.from({length:8},()=>Math.floor(rnd()*256)));
  let ctr=0;
  function frame(id){
    const b=constBytes[id].slice();
    if(id==='29B'){return [0x0D,0x01,0x4D,0x0C,0xFE,0x0F,0x0D,0x00];}           // max/min cell (not SOC)
    else if(id==='36A'){b[0]=0;b[1]=Math.round(car.soc());b[2]=0x0B;b[3]=ctr&255;b[4]=Math.round(car.soc());}
    else if(id==='29E'){return [0,0,0,0,Math.round(car.soc()),0,0,0];}
    else if(id==='289'){const t=Math.round(car.batT())+40;return [0,t,t,4,t,7];}
    else if(id==='29A'){return [0x0D,0x85,0x00,0x0F,0x08,0x0D,0x85,0x78];}
    else if(/^5[AB]/.test(id)){const w=[0x2CF0,0x4CEF,0x6CF0,0x8CF1];return w.flatMap(x=>[x>>8,x&255]);}
    else if(id==='3B0'){b[2]=Math.round(car.motT())+40;}
    else if(id==='4C6'){b[4]=175;}                       // 87.5 under A/2 (the other SOC candidate)
    else if(id==='4CA'){b[2]=28+40;}                      // constant = outside temp (distractor)
    else if(id==='348'){b[0]=ctr&255;}                    // counter
    else if(id==='155'){b[6]=Math.floor(Math.random()*256);} // noise
    return b;
  }
  const hx=n=>n.toString(16).toUpperCase().padStart(2,'0');
  const st={E:true,S:true,H:false,CAF:true,proto:'0',cra:null,cm:0,cf:0,sh:'7DF',stream:null,buf:''};
  function reset(){Object.assign(st,{E:true,S:true,H:false,CAF:true,proto:'0',cra:null,cm:0,cf:0,sh:'7DF'});}
  const emit=s=>setTimeout(()=>window.onObdData&&window.onObdData(s),0);
  const pass=id=>{const n=parseInt(id,16);if(st.cra)return id===st.cra;return (n&st.cm)===(st.cf&st.cm);};
  function line(id,b){
    const sp=st.S?' ':'';
    let data=b;let tail='';
    if(st.CAF){if(b[0]>7)tail='<DATA ERROR';data=b.slice(1,1+Math.min(7,b[0]));}
    return (st.H?id+sp:'')+data.map(hx).join(sp)+tail;
  }
  function startStream(){
    st.stream=setInterval(()=>{
      const out=[];ctr++;
      for(const id of ids){if(pass(id))out.push(line(id,frame(id)));if(out.length>=12)break;} // adapter can't keep up
      emit(out.join('\r')+'\r');
    },60);
  }
  function stopStream(){clearInterval(st.stream);st.stream=null;emit('\r>');}
  function reply(cmd){
    const c=cmd.replace(/\s+/g,'').toUpperCase();
    const ok='OK';
    if(c==='ATZ'){reset();return {d:900,r:'\r\rELM327 v1.5'};}
    if(c==='ATI')return {r:'ELM327 v1.5'};
    if(c==='ATRV')return {r:'13.5V'};
    if(/^ATE[01]$/.test(c)){st.E=c[3]==='1';return {r:ok};}
    if(/^ATS[01]$/.test(c)){st.S=c[3]==='1';return {r:ok};}
    if(/^ATH[01]$/.test(c)){st.H=c[3]==='1';return {r:ok};}
    if(/^ATCAF[01]$/.test(c)){st.CAF=c[5]==='1';return {r:ok};}
    if(/^ATSP[0-9A]$/.test(c)){st.proto=c[4];return {r:ok};}
    if(c==='ATCRA'){st.cra=null;st.cm=0;st.cf=0;return {r:ok};}
    if(/^ATCRA[0-9A-F]{3}$/.test(c)){st.cra=c.slice(5);return {r:ok};}
    if(/^ATCM[0-9A-F]{3}$/.test(c)){st.cm=parseInt(c.slice(4),16);st.cra=null;return {r:ok};}
    if(/^ATCF[0-9A-F]{3}$/.test(c)){st.cf=parseInt(c.slice(4),16);st.cra=null;return {r:ok};}
    if(/^ATSH[0-9A-F]{3}$/.test(c)){st.sh=c.slice(4);return {r:ok};}
    if(c==='ATMA')return {stream:true};
    if(c.startsWith('AT'))return {r:ok};
    // requests
    if(!st.CAF)return {r:'NO DATA'};
    if(st.proto==='0')return {d:1500,r:'SEARCHING...\rUNABLE TO CONNECT'};
    if(st.sh!=='7DF'&&st.sh!=='7E3')return {d:300,r:'NO DATA'};
    const R={'0100':'41 00 80 00 00 11','0120':'41 20 80 01 80 01','0140':'41 40 80 00 00 00','22F190':'7F 22 31'}[c];
    if(!R)return {d:200,r:'NO DATA'};
    const n=R.split(' ').length;
    const sp=st.S?' ':'';
    return {d:80,r:(st.H?'7EB'+sp+hx(n)+sp:'')+R.replace(/ /g,sp)};
  }
  window.__elm=st;
  window.AndroidObd=new Proxy({
    pairedDevices:()=>'[{"name":"สาย OBD แบบ USB (sim)","address":"usb","type":"USB"}]',
    bluetoothState:()=>'off',
    connect:()=>setTimeout(()=>window.onObdEvent&&window.onObdEvent({type:'connected',name:'สาย OBD แบบ USB'}),200),
    write:(data)=>{
      if(st.stream){stopStream();return;}             // any byte stops monitoring; the byte is discarded
      st.buf+=data;
      let i;while((i=st.buf.indexOf('\r'))>=0){
        const cmd=st.buf.slice(0,i);st.buf=st.buf.slice(i+1);
        if(!cmd.trim()){emit('>');continue;}
        const r=reply(cmd);const echo=st.E?cmd+'\r':'';
        if(r.stream){emit(echo);startStream();continue;}
        setTimeout(()=>emit(echo+r.r+'\r\r>'),r.d||30);
      }
    },
    shareText:()=>{window.__shared=true;},
  },{get:(o,k)=>k in o?o[k]:(()=>'')});
  window.AndroidApp=new Proxy({versionCode:()=>99},{get:(o,k)=>k in o?o[k]:(()=>'')});
})();
