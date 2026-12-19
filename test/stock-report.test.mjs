import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM, VirtualConsole} from 'jsdom';

const file = name => readFileSync(new URL('../docs/verification/stock-'+name+'-20261219.'+(name==='report'?'html':'json'),import.meta.url),'utf8');

test('多周期离线报告逐项核对三套策略、分红口径、成本与降仓快照', () => {
  const errors = [], console = new VirtualConsole();
  console.on('jsdomError',error=>errors.push(error.message));
  const {window} = new JSDOM(file('report'),{runScripts:'dangerously',virtualConsole:console});
  try {
    const {document} = window;
    const el = id => document.getElementById(id);
    const set = (id,value) => {
      el(id).value = String(value);
      el(id).dispatchEvent(new window.Event('change'));
    };
    assert.equal(document.querySelectorAll('[src],link[href]').length,0);
    assert.deepEqual(errors,[]);
    assert.equal(el('window').options.length,19);
    assert.equal(el('window').value,'1');
    const data = JSON.parse(el('dataset').textContent);
    const regular = JSON.parse(file('multi')), adjusted = JSON.parse(file('adjusted'));
    const sensitive = JSON.parse(file('sensitivity')), cross=JSON.parse(file('vintage-status'));
    const secondary=JSON.parse(el('vintage-data').textContent);
    assert.equal(secondary.length,8);
    for (const [i,row] of secondary.entries()) {
      const source=cross.results[i];
      assert.equal(row.name,source.name);
      assert.equal(row.end,source.end);
      assert.equal(row.n,source.panel.commonModel.n);
      for(const [j,key] of ['strategy','previous','control'].entries()) {
        assert.equal(row.values[j].pct,source.costAndImpact[key].pct);
        assert.equal(row.values[j].mdd,source.costAndImpact[key].mdd);
      }
    }
    assert.equal(data.length,19);
    const inputs = ['strategy','previous','control','limited'];
    for (const [i,w] of data.entries()) {
      const expected = regular.groups[w.key].rows.find(r=>r.group===w.group && r.from===w.from);
      const amended = adjusted.rows[i];
      assert.equal(amended.from,expected.from);
      assert.equal(amended.group,w.group);
      assert.equal(w.to,expected.to);
      assert.equal(w.dates[0],w.from);
      assert.equal(w.dates.at(-1),w.to);
      assert.equal(w.dates.length,w.interval ? 10 : 51);
      assert.equal(w.actions.events,amended.events);
      for (const [scenario,reference] of [[w.regular,expected],[w.actions,amended]]) {
        assert.equal(scenario.n,reference.panel.commonModel.n);
        assert.deepEqual(Object.keys(scenario.scenarios),['0','5','10','impact']);
        for (const [cost,accounts] of Object.entries(scenario.scenarios)) {
          assert.equal(accounts.length,4);
          for (const [j,account] of accounts.entries()) {
            assert.equal(account.series.length,w.dates.length);
            assert.ok(account.series.every(Number.isFinite));
            assert.equal(account.series.at(-1),account.pct);
            if(w.interval) assert.equal(account.entries,null);
            else {
              assert.deepEqual(account.entries.map(v=>v.horizon),[1,10]);
              for(const e of account.entries) assert.equal(e.n + e.missing + e.pending,account.buys);
            }
            if (cost==='0') {
              assert.equal(account.pct,reference[inputs[j]].pct);
              assert.equal(account.mdd,reference[inputs[j]].mdd);
              assert.equal(account.buys,reference[inputs[j]].buys);
              assert.equal(account.sells,reference[inputs[j]].sells);
              assert.equal(account.gaps,reference[inputs[j]].missingDays);
            } else if (cost==='impact') {
              if (reference===amended && !w.interval) {
                const actual=sensitive.rows[i].costs[inputs[j]];
                assert.equal(account.pct,actual.pct);
                assert.equal(account.mdd,actual.mdd);
              }
            } else if (j<3) {
              const stress = reference===expected ? reference.stress.find(s=>s.extra===+cost)[inputs[j]].pct
                : reference.stress.find(s=>s[0]===+cost)[j+1];
              assert.equal(account.pct,stress);
            }
          }
        }
      }
      set('window',i);
      assert.equal(el('entry-box').hidden,!!w.interval);
      assert.equal(el('entries').rows.length,w.interval?0:6);
      assert.equal(el('plot').querySelectorAll('polyline').length,3);
      assert.equal(el('hold').rows.length,9);
      assert.match(el('readout').textContent,new RegExp(w.to));
      assert.doesNotMatch(document.querySelector('main').textContent,/NaN|undefined|Infinity/);
    }
    const values = () => Array.from(el('metrics').querySelectorAll('b'),b=>b.textContent);
    el('reset').click();
    assert.deepEqual(values(),['+19.52%','+0.75%','+14.71%']);
    assert.match(el('entries').textContent,/129 \/ 244/);
    assert.match(el('certainty').textContent,/-0\.56，3\.33/);
    assert.match(el('holdtext').textContent,/6\.84%/);
    el('cursor').value = '0';
    el('cursor').dispatchEvent(new window.Event('input'));
    assert.match(el('readout').textContent,/2024-11-28/);
    assert.equal(Number(el('guide').getAttribute('x1')),0);
    set('risk',3);
    assert.deepEqual(values(),['+6.55%','+0.75%','+14.71%']);
    set('risk',0);
    set('actions','actions');
    assert.deepEqual(values(),['+16.23%','-2.20%','+15.66%']);
    set('cost',5);
    assert.equal(values()[0],'+15.44%');
    assert.equal(values()[2],'+15.39%');
    set('cost','impact');
    assert.deepEqual(values(),['+15.58%','-1.60%','+16.89%']);
    assert.match(el('warning').textContent,/冲击和 1% 限量/);
    set('cost',5);
    assert.equal(el('vintage').rows.length,4);
    assert.equal(el('vintage').rows[3].cells[1].textContent,'+9.81%');
    set('cross','all');
    assert.equal(el('vintage').rows[3].cells[1].textContent,'+2.89%');
    window.HTMLElement.prototype.scrollIntoView = () => {};
    el('hold').querySelector('button').click();
    assert.equal(el('window').value,'6');
    assert.equal(el('cost').value,'5');
    assert.equal(el('actions').value,'actions');
    assert.match(el('scope').textContent,/保留股票/);
    el('reset').click();
    assert.deepEqual(values(),['+19.52%','+0.75%','+14.71%']);
    assert.deepEqual(errors,[]);
  } finally { window.close(); }
});
