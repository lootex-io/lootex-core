import yaml, subprocess, sys, os
root=sys.argv[1]
class L(yaml.SafeLoader): pass
def any_tag(loader, suffix, node):
    return loader.construct_sequence(node) if isinstance(node, yaml.SequenceNode) else loader.construct_scalar(node) if isinstance(node, yaml.ScalarNode) else loader.construct_mapping(node)
L.add_multi_constructor('!', any_tag)
prod=yaml.load(open(root+'/docker-compose.prod.yml'),Loader=L)
base=yaml.load(open(root+'/docker-compose.yml'),Loader=L)
pc=prod['services']['prod-check']['command'][2].replace('$$','$')
rd=base['services']['redis']['command'][2].replace('$$','$').replace('/tmp/redis.conf', os.environ['CONF']).replace('exec redis-server','cat')
good='a'*48
cases={
 'all good': dict(),
 'upper placeholder pg': dict(POSTGRES_PASSWORD='CHANGE-ME-1234567890'),
 'mixed placeholder redis': dict(REDIS_PASSWORD='LootexPassword'),
 'ChangeMe jwt': dict(JWT_SECRET='ChangeMe'+'x'*40),
 'quote redis': dict(REDIS_PASSWORD='abcdefgh"ijklmnopq'),
 'backslash redis': dict(REDIS_PASSWORD='abcdefgh\\ijklmnopq'),
 'newline redis': dict(REDIS_PASSWORD='abcdefghijklmnop\nrequirepass x'),
 'tab redis': dict(REDIS_PASSWORD='abcdefghij\tklmnop'),
 'short ssr secret': dict(SSR_FORWARD_SECRET='s'*20),
 'ssr = jwt': dict(SSR_FORWARD_SECRET='j'*64),
 'dollar/single quote ok': dict(REDIS_PASSWORD="abc$def'ghijklmnop"),
}
for shell in ['/bin/sh','/bin/dash']:
  for name,over in cases.items():
    env=dict(PATH=os.environ['PATH'],JWT_SECRET='j'*64,AUTH_COOKIE_SECRET='c'*64,SSR_FORWARD_SECRET='s'*64,POSTGRES_PASSWORD=good,REDIS_PASSWORD=good,CONF=os.environ['CONF']); env.update(over)
    r=subprocess.run([shell,'-c',pc],env=env,capture_output=True,text=True)
    r2=subprocess.run([shell,'-c',rd],env=env,capture_output=True,text=True)
    print(f"{shell:9} {name:24} prod-check exit={r.returncode} {(r.stdout+r.stderr).strip()!r:.150} | redis exit={r2.returncode} {(r2.stdout+r2.stderr).strip()!r:.90}")
