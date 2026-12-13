import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseLessons,formatReminder} from '../hooks/lessons-remind.mjs';
function sample(s){
 const x=parseLessons('## G-00 卡\r\n- 正确做法：   \r\n\r\n   1. '+s+'\r\n- 来源：不应显示\r\n');
 return formatReminder(x,'demo').split('行）：').at(-1);
}
test('不从嵌套条件、命令或长句中间截断',()=>{
 const expected='先查（甲；乙「丙。丁」）再用 `'+ 'a'.repeat(150)+'。`。';
 assert.equal(sample(expected+'另一个动作。'),expected);
});
test('超长或不配对只给指向，不显示半条命令',()=>{
 for (const s of ['a'.repeat(900),'（开头。','`坏命令。']) assert.match(sample(s),/读原卡/);
});
