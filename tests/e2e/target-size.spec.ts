import { expect, test, type Locator, type Page } from '@playwright/test';
import { clearAll } from './helpers/db.js';
import { E2E_USER_HEADERS } from './pglite-config.js';

test.use({ extraHTTPHeaders: E2E_USER_HEADERS });
test.beforeEach(async ({ request }) => { await clearAll(request); });

// Sample the center and the four cardinal edges, not the transparent corners
// of circular buttons. A box alone can pass while another control covers it.
async function target(control: Locator) {
  await control.scrollIntoViewIfNeeded();
  await expect(control).toBeInViewport({ ratio: 0.99 });
  const result = await control.evaluate(el => {
    const { left, top, width, height } = el.getBoundingClientRect();
    const points = [[width/2,height/2], [2,height/2], [width-2,height/2], [width/2,2], [width/2,height-2]];
    return { width, height, blockers: points.map(([x,y]) => document.elementFromPoint(left+x,top+y))
      .filter(hit => !el.contains(hit)).map(hit => hit?.outerHTML.slice(0,160)) };
  });
  expect(result.width).toBeGreaterThanOrEqual(24);
  expect(result.height).toBeGreaterThanOrEqual(24);
  expect(result.blockers).toEqual([]);
}

async function open(page: Page, app: string, width: number) {
  await page.setViewportSize({width, height: 900});
  await page.addInitScript(() => localStorage.setItem('tutorial-dismissed','true'));
  await page.goto('/app');
  if (width === 320) await page.getByRole('button',{name:'Continue at this size'}).click();
  await page.getByTitle(app,{exact:true}).click();
  return page.getByRole('dialog',{name:app,exact:true});
}

for (const width of [1440, 320]) {
  test(`graph actions and recolor swatches at ${width}px`, async ({page, request}) => {
    await request.post('/api/entities',{data:{type:'Character',name:'Knight'}});
    const graph = await open(page,'Story Graph',width);
    const node = graph.getByRole('button',{name:'Open Knight'});
    await node.focus();
    // The audit found 14.5px graph targets on a zoomed-out canvas. Exercise
    // the actual wheel handler, not just the default fit-to-view scale.
    await node.hover();
    const initial = (await node.boundingBox())!.width;
    for (let i = 0; i < 10; i++) await page.mouse.wheel(0, 100);
    await expect.poll(async () => (await node.boundingBox())!.width).toBeLessThan(initial * 0.8);
    const del = graph.getByRole('button',{name:'Delete node'});
    await target(graph.getByRole('button',{name:'Connect node'}));
    await target(del);
    await del.click();
    const question = graph.getByRole('dialog',{name:'Delete Knight?'});
    await expect(question.getByRole('button',{name:'Delete',exact:true})).toBeEnabled();
    await question.getByRole('button',{name:'Cancel'}).click();
    await expect(question).toBeHidden();
    await node.click({button:'right'});
    await page.getByRole('menuitem',{name:'Recolor…'}).click();
    const swatches = page.locator('.entity-color-popover .swatch');
    await expect(swatches.first()).toBeVisible();
    for (const swatch of await swatches.all()) await target(swatch);
    await swatches.nth(1).click();
    await expect(swatches.nth(1)).toHaveAttribute('aria-pressed','true');
  });

  test(`map layer controls at ${width}px`, async ({page, request}) => {
    const loc = await (await request.post('/api/entities',{data:{type:'Location',name:'Coast'}})).json();
    const record = await (await request.post('/api/maps',{data:{name:'Layered map'}})).json();
    expect((await request.patch(`/api/maps/${record.id}`,{data:{width:640,height:480,locationId:loc.id}})).ok()).toBe(true);
    const map = await open(page,'World Map',width);
    const grid = map.getByTitle('Grid settings',{exact:true});
    await grid.click();
    await map.getByRole('button',{name:'Cancel'}).click();
    await map.getByRole('button',{name:'Place',exact:true}).click();
    const add = map.getByRole('button',{name:'Add art layer'});
    await add.click();
    const layers = map.getByRole('region',{name:'Layers'});
    const checks = layers.getByRole('checkbox');
    await expect(checks.last()).toHaveAccessibleName('Show Layer 1');
    for (const check of await checks.all()) await target(check);
    for (const role of ['textbox','combobox','slider'] as const) await target(layers.getByRole(role));
    await checks.last().uncheck();
    await expect(checks.last()).not.toBeChecked();
    await layers.getByRole('combobox').selectOption('screen');
    await expect(layers.getByRole('combobox')).toHaveValue('screen');
  });

  test(`timeline act header actions at ${width}px`, async ({page,request}) => {
    await request.post('/api/entities',{data:{type:'Act',name:'First Act',position:0}});
    const timeline = await open(page,'Timeline',width);
    await target(timeline.locator('.act-name'));
    const split = timeline.getByRole('button',{name:'Break into scenes'});
    await target(split);
    await split.click();
    await expect(timeline.locator('.scene-textarea')).toBeVisible();
  });
}
