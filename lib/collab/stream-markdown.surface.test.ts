import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/* 结构护栏：半截正文与落定正文必须走同一条渲染路径。
 *
 * 原来流式那段是 <p className='msg-para'>{text}</p> 纯文本，一旦落定换成正式条目才变成
 * markdown —— 人看到的是「开头格式不对，注入到一半忽然跳正」。 */
const src = readFileSync('components/collab/TaskThread.tsx', 'utf8');

test('流式半截正文与正式正文都走 MarkdownView', () => {
  assert.ok(!src.includes('<p className=' + String.fromCharCode(34) + 'msg-para' + String.fromCharCode(34) + '>{liveText}</p>'), '流式那段又退回纯文本了');
  assert.ok(!src.includes('<p className=' + String.fromCharCode(34) + 'msg-para' + String.fromCharCode(34) + '>{item.text}</p>'), '正式条目又退回纯文本了');
  assert.ok(
    src.includes('<MarkdownView text={stabilizeStreaming(liveText)} collapseAt={Infinity} />'),
    '流式那段要交给 MarkdownView，并且先补齐未闭合标记',
  );
  assert.ok(
    src.includes('<MarkdownView text={stabilizeStreaming(item.text)} collapseAt={Infinity} />'),
    '正式条目要交给 MarkdownView',
  );
});
