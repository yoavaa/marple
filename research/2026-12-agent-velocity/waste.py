import glob,json,os,re,collections,datetime,importlib.util,sys
sys.argv=['x']; spec=importlib.util.spec_from_file_location('b','both.py')
src=open('both.py').read().split('R={}')[0]; ns={}; exec(src,ns)
SRC,cls,ts=ns['SRC'],ns['cls'],ns['ts']
CAP=900
out={}
for s,(root,gf) in SRC.items():
  A=collections.defaultdict(collections.Counter)
  for f in glob.glob(root+'/*/*.jsonl'):
    g=gf(os.path.basename(os.path.dirname(f)))
    if g not in('vmr/jay','jay','dev-machine','wix','website','examples','aiditor'): continue
    recs=[]
    for l in open(f):
      try: recs.append(json.loads(l))
      except: pass
    if any(r.get('entrypoint')=='sdk-ts' for r in recs[:10]): continue
    pend={}; seen_cmd=collections.Counter()
    for r in recs:
      if r.get('type')=='system' and r.get('subtype')=='turn_duration': A[g]['agent']+=r['durationMs']/1000
      c=(r.get('message') or {}).get('content'); t=ts(r.get('timestamp'))
      if not isinstance(c,list): continue
      for b in c:
        if b.get('type')=='tool_use': pend[b['id']]=(b['name'],(b.get('input') or {}).get('command',''),t)
        if b.get('type')=='tool_result' and b.get('tool_use_id') in pend:
          n,cmd,t0=pend.pop(b['tool_use_id']); dt=(t-t0) if t and t0 else 0
          if dt>CAP: A[g]['outlier']+=dt; continue
          if n=='AskUserQuestion': A[g]['ask_user']+=dt; continue
          k=cls(cmd) if n=='Bash' else ('agent' if n in('Agent','Task') else 'other_tool')
          if n=='Bash' and k=='other' and re.search(r'^\s*(grep|rg|find|ls|cat|sed -n|head|tail|git (log|show|diff|status))',re.sub(r'^(cd [^&;]+(&&|;)\s*)+','',cmd)): k='explore'
          if k=='agent': A[g]['subagent']+=dt; continue
          A[g]['t_'+k]+=dt
          if b.get('is_error'): A[g]['failed']+=dt
          if k in('test','build'):
            key=re.sub(r'\s+',' ',cmd.strip())[:200]
            if seen_cmd[key]: A[g]['rerun']+=dt
            seen_cmd[key]+=1
  out[s]=A
  print(f"\n===== {s}: share of agent time")
  print(f"{'project':12}{'agentH':>7}{'model':>7}{'test':>6}{'build':>6}{'install':>8}{'ci':>5}{'explore':>8}{'other':>6}{'failed*':>8}{'rerun*':>7}{'askUser':>8}")
  for g,a in sorted(A.items(),key=lambda x:-x[1]['agent']):
    T=a['agent'] or 1; tools=sum(v for k,v in a.items() if k.startswith('t_'))+a['subagent']
    p=lambda v: f"{100*v/T:5.0f}%"
    print(f"{g:12}{T/3600:7.1f}{p(max(T-tools,0)):>7}{p(a['t_test']):>6}{p(a['t_build']):>6}{p(a['t_install']):>8}{p(a['t_ci']):>5}{p(a['t_explore']):>8}{p(a['t_other']+a['t_other_tool']):>6}{p(a['failed']):>8}{p(a['rerun']):>7}{a['ask_user']/60:7.0f}m")
print("\n* failed = tool time in calls that errored; rerun = test/build commands identical to one already run in the same session")
