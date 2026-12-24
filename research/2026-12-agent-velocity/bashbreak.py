import glob,json,os,re,collections,datetime,sys
H=os.path.expanduser('~')
def ts(s): return datetime.datetime.fromisoformat(s.replace('Z','+00:00')).timestamp() if s else None
targets={'vmr':'-Users-yoav-work-jay-wix-vmr-repo-jay','jay':'-Users-yoav-work-jay-jay','devm':'-Users-yoav-work-jay-jay-dev-machine','wix':'-Users-yoav-work-jay-wix','aid':'-Users-yoav-work-jay-aiditor','ab':'-Users-yoav-work-jay-agentboard','ex':'-Users-yoav-work-jay-examples','web':'-Users-yoav-work-jay-jay-website'}
for k,d in targets.items():
  prs=set(); slow=[]; first=collections.Counter(); firsts=collections.Counter()
  for f in glob.glob(f'{H}/.claude/projects/{d}/*.jsonl')+glob.glob(f'{H}/.claude/projects/{d}/*/subagents/*.jsonl'):
    pend={}
    for l in open(f):
      try: r=json.loads(l)
      except: continue
      if r.get('type')=='pr-link': prs.add((r.get('prRepository'),r.get('prNumber')))
      c=(r.get('message') or {}).get('content')
      if not isinstance(c,list): continue
      for b in c:
        if b.get('type')=='tool_use' and b.get('name')=='Bash': pend[b['id']]=(b['input'].get('command',''),ts(r.get('timestamp')))
        if b.get('type')=='tool_result' and b.get('tool_use_id') in pend:
          cmd,t0=pend.pop(b['tool_use_id']); t1=ts(r.get('timestamp'))
          dt=(t1-t0) if (t0 and t1) else 0
          w=re.sub(r'^((cd|export|source) [^&;]+(&&|;)\s*)+','',cmd.strip()).split()
          w0=' '.join(w[:2]) if w else ''
          first[w0]+=1; firsts[w0]+=dt
          slow.append((dt,cmd[:170].replace('\n',' '),b.get('is_error')))
  print(f'\n#### {k}: unique PRs={len(prs)} {sorted(prs,key=str)[:6]}')
  print(' time by cmd prefix (min,count):',[(c,round(firsts[c]/60),first[c]) for c,_ in firsts.most_common(12)])
  for dt,c,e in sorted(slow,reverse=True)[:7]: print(f'  {dt/60:5.1f}m {"ERR" if e else "   "} {c}')
