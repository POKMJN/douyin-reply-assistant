// v2.3.6 生产样本回归：2027-01-02 周六两条日期错位样本必须被日期守卫拦截，
// 正确星期/节日与防误杀反例放行。用法：node verify-v236.cjs（exit 0 = 全部通过）
const assert = require('node:assert/strict')
require('./tests/setup.cjs')
const { checkDateConsistency, checkV137TextGuards, shanghaiTodayLabel } = require('./electron/ai-service.cjs')

const JAN2 = new Date('2027-01-02T08:00:00+08:00').getTime()
const JAN1 = new Date('2027-01-01T08:00:00+08:00').getTime()
let passed = 0
const ok = (name, cond) => { assert.ok(cond, name); passed += 1; console.log(`PASS ${name}`) }

ok('A1 样本一周五被拦', checkDateConsistency('周五加油呀，最近忙不忙呀？', JAN2).reason === 'weekday_mismatch')
ok('A2 样本二元旦被拦', checkDateConsistency('嗨呀，元旦快乐呀！🎉', JAN2).reason === 'festival_mismatch')
ok('A3 合并守卫入口命中', checkV137TextGuards('周五加油呀', { now: JAN2 }).blocked)
ok('B1 1月1日周五放行', !checkDateConsistency('周五加油呀', JAN1).blocked)
ok('B2 1月1日元旦放行', !checkDateConsistency('元旦快乐呀', JAN1).blocked)
ok('B3 周六/周末放行', !checkDateConsistency('周六好呀，周末愉快', JAN2).blocked)
ok('C1 上周五放行', !checkDateConsistency('上周五那家店还记得不', JAN2).blocked)
ok('C2 下周一见放行', !checkDateConsistency('下周一见呀', JAN2).blocked)
ok('C3 元旦提及放行', !checkDateConsistency('元旦那天去哪玩了', JAN2).blocked)
ok('C4 提前祝放行', !checkDateConsistency('提前祝你春节快乐呀', JAN2).blocked)
ok('D1 今日标签正确', shanghaiTodayLabel(JAN2).label === '2027年1月2日 星期六' && shanghaiTodayLabel(JAN2).festival === '')
console.log(`verify-v236 ${passed}/${passed} PASS`)
