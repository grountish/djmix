"""Traktor analysis from ID3 PRIV:TRAKTOR4 frames -> JSON {fileName: {bpm, grid_ms[], cues[], transients[[t, strength, x]]}}.
Chunk = 4-byte reversed id, u32 LE length, u32 LE version, payload. HBPM: float32 LE. CUEP: u32 ver, u32 count,
entries {u32 nameLen, UTF-16LE name, u32 displ, u32 type (4 = AutoGrid), f64 start_ms, f64 len_ms, i32 repeats, i32 hotcue}.
TRN3: u32 count, entries {f64 time_s, f32 strength, f32 x}."""
import json, os, struct, sys

def syncsafe(b): return (b[0]<<21)|(b[1]<<14)|(b[2]<<7)|b[3]

def id3_priv_frames(path):
    with open(path,'rb') as f:
        head=f.read(10)
        if head[:3]!=b'ID3': return []
        ver=head[3]; flags=head[5]; size=syncsafe(head[6:10]); data=f.read(size)
    pos=syncsafe(data[0:4]) if (ver==4 and flags&0x40) else 0
    out=[]
    while pos+10<=len(data):
        fid=data[pos:pos+4]
        if fid==b'\x00\x00\x00\x00': break
        fsz=syncsafe(data[pos+4:pos+8]) if ver==4 else struct.unpack('>I',data[pos+4:pos+8])[0]
        body=data[pos+10:pos+10+fsz]
        if fid==b'PRIV':
            owner,_,rest=body.partition(b'\x00'); out.append((owner.decode('latin1'),rest))
        pos+=10+fsz
    return out

def chunks(buf):
    pos=0; out=[]
    while pos+12<=len(buf):
        cid=buf[pos:pos+4][::-1]
        if cid==b'\0\0\0\0': break
        if not all(32<=c<127 for c in cid): return None
        ln,ver=struct.unpack('<II',buf[pos+4:pos+12])
        if ln>len(buf)-pos-12: return None
        out.append((cid.decode('latin1'),ver,buf[pos+12:pos+12+ln])); pos+=12+ln
    return out

def parse_traktor(rest):
    result={'bpm':None,'grid_ms':[],'cues':[],'transients':[]}
    def walk(buf):
        c=chunks(buf)
        if not c: return
        for cid,ver,payload in c:
            if cid=='HBPM' and len(payload)==4: result['bpm']=struct.unpack('<f',payload)[0]
            elif cid=='BPMQ' and len(payload)==4: result['bpm_quality']=struct.unpack('<f',payload)[0]
            elif cid=='CUEP':
                pos=8
                ver_,n=struct.unpack('<II',payload[:8])
                for _ in range(n):
                    nl=struct.unpack('<I',payload[pos:pos+4])[0]; pos+=4
                    name=payload[pos:pos+2*nl].decode('utf-16-le','replace'); pos+=2*nl
                    displ,ctype=struct.unpack('<ii',payload[pos:pos+8]); pos+=8
                    start,length=struct.unpack('<dd',payload[pos:pos+16]); pos+=16
                    repeats,hot=struct.unpack('<ii',payload[pos:pos+8]); pos+=8
                    result['cues'].append({'name':name,'type':ctype,'start_ms':start,'len_ms':length,'hotcue':hot})
                    if ctype==4: result['grid_ms'].append(start)
            elif cid=='TRN3':
                n=struct.unpack('<I',payload[:4])[0]; pos=4
                for _ in range(n):
                    t,s,x=struct.unpack('<dff',payload[pos:pos+16]); pos+=16
                    result["transients"].append([round(t,5),round(s,4),round(x,3) if x==x and abs(x)<1e9 else 0.0])
            elif cid in ('TRMD','DATA'): walk(payload)
    walk(rest)
    return result

if __name__=='__main__':
    lib=json.load(open(os.path.expanduser('~/Library/Application Support/djmix/track-library.json')))
    out={}
    for t in lib:
        for owner,rest in id3_priv_frames(t['filePath']):
            if owner=='TRAKTOR4': out[t['fileName']]=parse_traktor(rest)
    json.dump(out,open(sys.argv[1],'w'))
    for k,v in out.items():
        print(f"{k[:40]:40} bpm={v['bpm']!s:20} q={v.get('bpm_quality')} grid_ms={[round(g,1) for g in v['grid_ms']]} cues={[(c['name'],c['type']) for c in v['cues'] if c['type']!=4][:4]} transients={len(v['transients'])}")
