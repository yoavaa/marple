import glob,json,os,re,collections,datetime,statistics as st,sys
H=os.path.expanduser('~')
def ts(s): return datetime.datetime.fromisoformat(s.replace('Z','+00:00')).timestamp() if s else None
LOCAL={'jay-wix-vmr-repo-jay':'vmr/jay','jay-jay':'jay','jay-jay-dev-machine':'dev-machine','jay-jay-dev-machine-design-log':'dev-machine','jay-wix':'wix','jay-aiditor':'aiditor','jay-aiditor-examples-starter':'aiditor','jay-agentboard':'agentboard','jay-examples':'examples','jay-examples-jay-studio-store':'examples','jay-examples-jay-onsko-shop':'examples','jay-jay-website':'website'}
def coder_group(d):
  m=re.match(r'-home-coder--coderplex-(?:sessions-(.+)-[0-9a-f]{8}-worktree|git-cache-git-github-com-[^-]+(?:-[^-]+)?-(.+)-git-git)$',d)
  if not m: return None
  r=m.group(1) or m.group(2)
  r=re.sub(r'^(jay-framework|wix-private|wix-incubator)-','',r)
  return {'wix-vmr-repo':'vmr/jay','jay-dev-machine':'dev-machine','jay-aiditor':'aiditor','examples':'examples','example-store-light':'examples','example-studio-store':'examples','onsko-shop-template':'examples','website':'website','wix':'wix','jay':'jay','jay-brain':'jay-brain','generic':'generic'}.get(r,r)
SRC={'laptop':(H+'/.claude/projects',lambda d:LOCAL.get(d.replace('-Users-yoav-work-',''))),
     'coder':('coder-projects',coder_group)}
CAP=900
def cls(cmd):
  c=re.sub(r'^((cd|export|source|[A-Z_]+=)\S* [^&;]*(&&|;)\s*)+','',cmd.strip())
  if re.search(r'\b(vitest|jest|playwright|bazel test|yarn test|npm test|node --test|yarn confirm|UPDATE_FIXTURES)',c): return 'test'
  if re.search(r'\b(bazel build|tsc|yarn build|npm run build|vite build|build:)',c): return 'build'
  if re.search(r'\b(npm (i|install|ci)|yarn install|install-all)\b',c): return 'install'
  if re.search(r'\b(gh pr (checks|view)|gh run|statusCheckRollup|sleep \d)',c): return 'ci'
  return 'other'
R={}
for src,(root,gf) in SRC.items():
  P=collections.defaultdict(lambda: collections.defaultdict(float)); prs=collections.defaultdict(set); ctx=collections.defaultdict(list); lat=collections.defaultdict(list); models=collections.defaultdict(collections.Counter); dates=collections.defaultdict(list)
  for f in glob.glob(root+'/*/*.jsonl'):
    g=gf(os.path.basename(os.path.dirname(f)))
    if not g: continue
    recs=[]
    for l in open(f):
      try: recs.append(json.loads(l))
      except: pass
    if any(r.get('entrypoint')=='sdk-ts' for r in recs[:10]): continue
    subs=glob.glob(f[:-6]+'/subagents/*.jsonl')
    allr=[(r,False) for r in recs]
    for s in subs:
      for l in open(s):
        try: allr.append((json.loads(l),True))
        except: pass
    hum=0; pend={}; seen=set(); prevu=None; ag=0
    for r,sub in allr:
      if r.get('type')=='pr-link': prs[g].add((r.get('prRepository'),r.get('prNumber')))
      if not sub and r.get('type')=='system' and r.get('subtype')=='turn_duration': P[g]['agent_s']+=r['durationMs']/1000; ag+=1
      if r.get('type')=='system' and r.get('subtype')=='compact_boundary': P[g]['compacts']+=1
      c=(r.get('message') or {}).get('content'); t=ts(r.get('timestamp'))
      if not sub and t: dates[g].append(t)
      if not sub and r.get('type')=='user' and not r.get('isMeta'):
        if isinstance(c,str) and not c.startswith('<') and '[Request interrupted' not in c: hum+=1
        elif isinstance(c,list) and (r.get('origin') or {}).get('kind')=='human' and any(b.get('type')=='text' and not b['text'].startswith('<') for b in c): hum+=1
      if not sub and r.get('type')=='user': prevu=t
      if not sub and r.get('type')=='assistant':
        m=r['message']; mid=m.get('id')
        if mid not in seen:
          seen.add(mid); u=m.get('usage') or {}; models[g][m.get('model')]+=1
          cc=u.get('input_tokens',0)+u.get('cache_read_input_tokens',0)+u.get('cache_creation_input_tokens',0)
          if cc: ctx[g].append(cc)
          if prevu and t and 0<t-prevu<600: lat[g].append(t-prevu)
      if not isinstance(c,list): continue
      for b in c:
        if b.get('type')=='tool_use':
          n=b['name']; i=b.get('input') or {}; P[g]['tools']+=1
          if n in('Edit','MultiEdit','Write'):
            P[g]['edits']+=1
            if n=='Write': P[g]['lines']+=(i.get('content') or '').count('\n')+1
            else:
              for e in i.get('edits') or [i]: P[g]['lines']+=(e.get('new_string') or '').count('\n')+1
          pend[b['id']]=(n,i.get('command',''),t)
        if b.get('type')=='tool_result' and b.get('tool_use_id') in pend:
          n,cmd,t0=pend.pop(b['tool_use_id']); dt=(t-t0) if t and t0 else 0
          if b.get('is_error'): P[g]['errs']+=1
          if n=='Bash':
            k=cls(cmd); dt=0 if dt>CAP else dt
            P[g]['bash_'+k]+=dt; P[g]['n_'+k]+=1
            if re.search(r'bazel (build|test)',cmd): P[g]['bazel_n']+=1; P[g]['bazel_s']+=dt
    if hum==0 and ag==0: continue
    P[g]['sessions']+=1; P[g]['prompts']+=hum
  R[src]=dict(P=P,prs=prs,ctx=ctx,lat=lat,models=models,dates=dates)
  print(f"\n===== {src}")
  print(f"{'project':12}{'sess':>5}{'prm':>5}{'agH':>6}{'PRs':>5}{'agH/PR':>7}{'lines/agH':>10}{'err%':>6}{'cmp':>4}{'ctxMed':>7}{'lat':>6}{'test%':>6}{'build%':>7}{'ci%':>5}{'bazel n/avg s':>14}  dates  top model")
  for g,d in sorted(P.items(),key=lambda x:-x[1]['agent_s']):
    ah=d['agent_s']/3600
    if ah<0.05: continue
    npr=len(prs[g]); tot=d['agent_s'] or 1
    ds=sorted(dates[g]); dr=datetime.datetime.fromtimestamp(ds[0]).strftime('%m-%d')+'..'+datetime.datetime.fromtimestamp(ds[-1]).strftime('%m-%d')
    mm=models[g].most_common(1)[0]; share=100*mm[1]/sum(models[g].values())
    print(f"{g:12}{int(d['sessions']):5}{int(d['prompts']):5}{ah:6.1f}{npr:5}{(ah/npr if npr else float('nan')):7.2f}{d['lines']/ah:10.0f}{100*d['errs']/max(d['tools'],1):6.1f}{int(d['compacts']):4}{st.median(ctx[g])/1000:6.0f}k{st.median(lat[g]):5.1f}s{100*d['bash_test']/tot:5.0f}%{100*d['bash_build']/tot:6.0f}%{100*d['bash_ci']/tot:4.0f}%{int(d['bazel_n']):6}/{(d['bazel_s']/d['bazel_n'] if d['bazel_n'] else 0):5.0f}s  {dr}  {mm[0]} {share:.0f}%")
import pickle; pickle.dump({s:{k:(dict(v) if not isinstance(v,dict) else {g:(dict(x) if hasattr(x,'items') else x) for g,x in v.items()}) for k,v in r.items()} for s,r in R.items()},open('both.pkl','wb'))
