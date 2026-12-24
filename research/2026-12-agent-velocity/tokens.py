import glob,json,os,collections
exec(open('both.py').read().split('R={}')[0])
for src,(root,gf) in SRC.items():
  A=collections.defaultdict(lambda: collections.defaultdict(float)); U=collections.defaultdict(set)
  for f in glob.glob(root+'/*/*.jsonl'):
    g=gf(os.path.basename(os.path.dirname(f)))
    if not g: continue
    recs=[]
    for l in open(f):
      try: recs.append(json.loads(l))
      except: pass
    if any(r.get('entrypoint')=='sdk-ts' for r in recs[:10]): continue
    allr=list(recs)
    for s in glob.glob(f[:-6]+'/subagents/*.jsonl'):
      for l in open(s):
        try: allr.append(json.loads(l))
        except: pass
    seen=set(); prs=set(); hum=0
    for r in allr:
      if r.get('type')=='pr-link': prs.add((r.get('prRepository'),r.get('prNumber')))
      if r.get('type')=='system' and r.get('subtype')=='turn_duration': A[g]['agH']+=r['durationMs']/3.6e6
      m=r.get('message') if r.get('type')=='assistant' else None
      if not m or m.get('id') in seen: continue
      seen.add(m.get('id')); u=m.get('usage') or {}
      A[g]['inp']+=u.get('input_tokens',0)+u.get('cache_read_input_tokens',0)+u.get('cache_creation_input_tokens',0)
      A[g]['cr']+=u.get('cache_read_input_tokens',0)
      A[g]['out']+=u.get('output_tokens',0)
    A[g]['sess']+=1; A[g]['del']+=max(len(prs),1); A[g]['zero']+=(len(prs)==0); A[g]['uniq']+=0; U[g]|=prs
  print(src)
  for g,a in sorted(A.items(),key=lambda x:-x[1]['inp']):
    d=a['del']
    print(f"  {g:12} sess={a['sess']:3.0f} noPR={a['zero']:3.0f} deliv={d:3.0f} uniqPR={len(U[g]):3} | in/PR={a['inp']/d/1e6:5.1f}M out/PR={a['out']/d/1e3:4.0f}k | in/agH={a['inp']/a['agH']/1e6:4.0f}M out/agH={a['out']/a['agH']/1e3:4.0f}k | agH/PR={a['agH']/d:.2f} (old {a['agH']/max(len(U[g]),1):.2f}) | fresh-in%={100*(a['inp']-a['cr'])/a['inp']:.1f}")
