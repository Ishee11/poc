import assert from 'node:assert/strict';

// Exercise the real creation dialog through visible form fields. Both fixture
// variants end on 1,000 chips for the existing ledger lifecycle assertions.
export async function fillStartBuyIn({ev, until, manual = false}) {
  await until("!!document.querySelector('#modal-form [name=default_buy_in_chips]')");
  const value = name => ev(`Number(document.querySelector('#modal-form [name=${name}]').value)`);
  const edit = (name, amount) => ev(`(() => {
    const input = document.querySelector('#modal-form [name=${name}]');
    input.value = ${JSON.stringify(String(amount))};
    input.dispatchEvent(new Event('input',{bubbles:true}));
    input.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  const amount = 'default_buy_in_chips';
  assert.equal(await value(amount), 100 * await value('big_blind'), 'initial buy-in follows the actual blind');
  await edit('big_blind', 25);
  assert.equal(await value(amount), 2500, 'blind changes update the suggested buy-in');
  if (manual) {
    await edit(amount, 1000);
    await edit('big_blind', 50);
    assert.equal(await value(amount), 1000, 'editing the blind must not overwrite a custom amount');
  } else {
    await edit('big_blind', 10);
    assert.equal(await value(amount), 1000);
  }
}
