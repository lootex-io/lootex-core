"""WD handoff H3: every paginated request DTO takes `limit` through QueryLimit()
(common/validators/query-fields.ts): optional, default 20, invalid -> 400.
Run from the repo root: python3 apply-query-limit.py   (idempotent)"""
import re, sys
FILES = ['account/account.dto.ts', 'asset/asset.dto.ts', 'collection/collection.dto.ts',
         'contract/contract.dto.ts', 'explore/explore.dto.ts', 'order/order.dto.ts']
BLOCK = re.compile(
    r"(?P<api>  @ApiProperty\((?P<args>[^)]*)\)\n)?"
    r"(?P<pre>(?:  @IsInt\(\)\n)?)"
    r"  @Transform\(\(\{ value: limit \}\) => \{\n    return (?:limit \? )?parseInt\(limit, 10\)(?: : 10)?;\n  \}\)\n"
    r"(?P<mid>(?:  @IsInt\(\)\n)?)"
    r"  @Transform\((?P<fn>queryLimit|queryLimitUpTo\((?P<max>[A-Z_]+)\))\)(?P<cmt>[^\n]*)\n"
    r"(?:  @IsInt\(\)\n)?"
    r"  limit(?P<opt>\??): number;")
total = 0
for f in FILES:
    p = 'apps/server/src/api/v3/' + f
    s = open(p).read()
    def rep(m):
        args = (m.group('args') or '').strip()
        maximum = m.group('max')
        api = "  @ApiProperty({ required: false, default: 20%s })\n" % (
            f", maximum: {maximum}" if maximum else '')
        dec = f"  @QueryLimit({maximum or ''}){m.group('cmt')}\n"
        return api + dec + "  limit" + m.group("opt") + ": number;"
    s2, n = BLOCK.subn(rep, s)
    total += n
    if n and 'QueryLimit' not in s.split('export class')[0]:
        # import next to QueryPage
        s2 = re.sub(r"(import \{[^}]*?)\bQueryPage\b", r"\1QueryLimit,\n  QueryPage", s2, count=1)
    open(p, 'w').write(s2)
    print(p, n)
print('blocks', total)
