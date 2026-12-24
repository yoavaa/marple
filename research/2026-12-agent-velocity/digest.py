import glob,json,os,re,datetime
H=os.path.expanduser('~')
def ts(s): return datetime.datetime.fromisoformat(s.replace('Z','+00:00')) if s else None
OUT='digests'
idx=[]
for f in glob.glob(H+'/.claude/projects/*/*.jsonl'):
  proj=os.path.basename(os.path.dirname(f)).replace('-Users-yoav-work-','')
  lines=[];pend={};ep=None;last=None;n=0
  for l in open(f):
    try: d=json.loads(l)
    except: continue
    if d.get('entrypoint') and not ep: ep=d['entrypoint']
    t=ts(d.get('timestamp'))
    if t and last and (t-last).total_seconds()>600: lines.append(f'   ---- gap {int((t-last).total_seconds()/60)} min ----')
    if t: last=t
    hh=t.strftime('%m-%d %H:%M') if t else ''
    ty=d.get('type')
    if ty=='system' and d.get('subtype')=='compact_boundary': lines.append(f'[{hh}] ### CONTEXT COMPACTED')
    c=(d.get('message') or {}).get('content')
    if ty=='user':
      if isinstance(c,str) and not d.get('isMeta') and not c.startswith('<'):
        lines.append(f'[{hh}] USER: {c[:1200]}'); n+=1
      elif isinstance(c,list):
        for b in c:
          if b.get('type')=='text' and not d.get('isMeta') and not b['text'].startswith('<'):
            lines.append(f'[{hh}] USER: {b["text"][:1200]}'); n+=1
          if b.get('type')=='tool_result' and b.get('tool_use_id') in pend:
            name,desc,t0=pend.pop(b['tool_use_id']); dt=int((t-t0).total_seconds()) if t and t0 else 0
            rc=b.get('content'); rc=rc if isinstance(rc,str) else ' '.join(x.get('text','') for x in (rc or []) if isinstance(x,dict))
            err=' ERR: '+rc[:400].replace('\n',' | ') if b.get('is_error') else ''
            lines.append(f'[{hh}]   {name}({dt}s): {desc}{err}')
    if ty=='assistant' and isinstance(c,list):
      for b in c:
        if b.get('type')=='text' and b['text'].strip(): lines.append(f'[{hh}] A: {b["text"][:500]}')
        if b.get('type')=='tool_use':
          i=b.get('input') or {}; nm=b['name']
          desc=i.get('command') or i.get('file_path') or i.get('description') or i.get('prompt') or json.dumps(i)
          pend[b['id']]=(nm,str(desc)[:220].replace('\n',' ⏎ '),t)
  if ep=='sdk-ts' or n==0: continue
  out=f'{OUT}/{proj}__{os.path.basename(f)[:8]}.txt'
  open(out,'w').write('\n'.join(lines)); idx.append((proj,out,len(lines),os.path.getsize(out)))
for p,o,nl,sz in sorted(idx): print(p,o,nl,sz//1024,'KB')
