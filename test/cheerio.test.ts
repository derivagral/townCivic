import { load } from 'cheerio';
import { expect, it } from 'vitest';

it('selects and orders nested agenda links through the Cheerio adapter', () => {
  const $ = load(`
    <section><h2>Agenda</h2><!-- gap -->
      <ul><li><a href="/1">First <strong>meeting</strong></a></li>
          <li><a href="/2">Second meeting</a></li></ul>
    </section>
    <aside><a href="/3">Other</a></aside>
  `);
  const links = $('section').find('li:last-child a, h2 + ul > li a[href]');
  expect(links.map((_, link) => $(link).attr('href')).get()).toEqual(['/1', '/2']);
  expect(links.first().text()).toBe('First meeting');
  expect(links.filter(':has(strong)')).toHaveLength(1);
});
