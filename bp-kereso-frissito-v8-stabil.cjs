const { chromium } = require('playwright');
const { writeFile, rename } = require('node:fs/promises');
const { join } = require('node:path');

const site = 'https://budapestpszichologia.hu/munkatarsak/';
const directory = 'https://budapestpszichologia.hu/munkatarsaink/';

// A profilok és foglalóoldalak egyenként rövid határidőt kapnak.
// A teljes futás így nem tud egy-egy beragadt oldal miatt közel egy órára nyúlni.
const profileTimeout = 30000;
const navigationTimeout = 45000;
const profileAttempts = 3;
const retryDelay = 1500;

const clinics = {
  haller: /Haller utca 88/i,
  bartok: /Bartók Béla út 9/i,
  aradi: /Aradi utca 38/i,
  pesti: /Pesti út 70/i
};

const from = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Budapest'
}).format(new Date());

const end = new Date(from + 'T00:00:00Z');
end.setUTCDate(end.getUTCDate() + 12);
const until = end.toISOString().slice(0, 10);

const clinicKeys = label =>
  Object.keys(clinics).filter(key => clinics[key].test(label));

const exactButton = (page, name) =>
  page.getByRole('button', { name, exact: true });

const visible = locator =>
  locator.filter({ visible: true });

const emptyMonth = page =>
  visible(
    page.getByText(
      /No slots? available this month|Nincs.*(?:szabad )?időpont|Nincs elérhető/i
    )
  );

async function discoverProfiles(context) {
  const page = await context.newPage();

  try {
    let response;
    let lastError;

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        response = await page.goto(directory, {
          waitUntil: 'domcontentloaded',
          timeout: 60000
        });

        if (response && response.ok()) break;
        throw Error('A munkatársak oldala nem elérhető.');
      } catch (error) {
        lastError = error;
        if (attempt === 3) throw lastError;
        console.warn(
          `A munkatársak oldala nem töltődött be (${attempt}/3), újrapróbálás.`
        );
        await page.waitForTimeout(3000);
      }
    }

    if (!response || !response.ok()) {
      throw Error('A munkatársak oldala nem elérhető.');
    }

    const cards = page.locator('.bp-card-title a');

    await cards.first().waitFor();

    const entries = await cards.evaluateAll(nodes =>
      nodes.map(node => ({
        name: node.textContent.trim(),
        url: node.href
      }))
    );

    const profiles = new Map();

    for (const entry of entries) {
      const url = new URL(entry.url);

      const match = /^\/munkatarsak\/([a-z0-9-]+)\/?$/
        .exec(url.pathname);

      if (
        url.origin !== new URL(site).origin ||
        !match ||
        !entry.name
      ) {
        throw Error('Érvénytelen munkatársi profil.');
      }

      profiles.set(match[1], {
        name: entry.name,
        path: match[1]
      });
    }

    if (profiles.size < 30) {
      throw Error(
        'Gyanúsan kevés munkatárs: ' + profiles.size
      );
    }

    console.log(
      'Automatikusan felismert munkatársak: ' +
      profiles.size
    );

    return [...profiles.values()];

  } finally {
    await page.close();
  }
}

async function rejectOptionalCookies(banner) {
  await banner.getByText(
    'Sütik beállítása',
    { exact: true }
  ).click();

  const save = banner.getByText(
    'Beállítások mentése',
    { exact: true }
  );

  await save.waitFor({ state: 'visible' });

  const optionalCookies = [];

  for (
    const checkbox of
    await visible(banner.getByRole('checkbox')).all()
  ) {
    if (await checkbox.isEnabled()) {
      optionalCookies.push(checkbox);
    }
  }

  if (optionalCookies.length !== 3) {
    throw Error(
      `A sütis ablakban 3 opcionális kapcsolót vártam, de ${optionalCookies.length} található.`
    );
  }

  for (const checkbox of optionalCookies) {
    await checkbox.uncheck();
  }

  await save.click();
  await banner.waitFor({ state: 'hidden' });
}

async function continueBooking(page) {
  const banner = page.locator('#adops-consent-wrapper');
  const next = exactButton(page, 'Tovább');

  await visible(banner.or(next)).first().waitFor();

  if (!(await banner.isVisible())) {
    try {
      await next.click();
      return;
    } catch (error) {
      if (
        error.name !== 'TimeoutError' ||
        !(await banner.isVisible())
      ) {
        throw error;
      }
    }
  }

  await rejectOptionalCookies(banner);
  await next.click();
}

function normalizeBookingDate(value) {
  const parts = /^(\d{4})-(\d{1,2})-(\d{1,2})$/
    .exec(value);

  if (!parts) {
    throw Error('Érvénytelen dátum: ' + value);
  }

  const [, year, month, day] = parts;

  const date =
    `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;

  const parsed = new Date(date + 'T00:00:00Z');

  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== date
  ) {
    throw Error('Érvénytelen dátum: ' + value);
  }

  return date;
}

async function selectMonth(page, date) {
  const yearValue = String(date.getUTCFullYear());
  const monthNames = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december'
  ];
  const hungarianMonthNames = [
    'január', 'február', 'március', 'április', 'május', 'június',
    'július', 'augusztus', 'szeptember', 'október', 'november', 'december'
  ];
  const targetMonths = [
    monthNames[date.getUTCMonth()],
    hungarianMonthNames[date.getUTCMonth()]
  ];

  // A foglalófelület a saját hónapváltó gombján frissíti az elérhetőségi
  // API-t. A selectOption() önmagában néha csak a feliratot állítja át,
  // ezért a látható Next month vezérlőt használjuk.
  const next = visible(
    page.getByRole('button', { name: 'Next month', exact: true })
  ).first();
  const selects = page.locator('select:visible');
  const selectData = await selects.evaluateAll(nodes =>
    nodes.map((node, index) => ({
      index,
      options: [...node.options].map(option => ({
        value: option.value,
        text: option.textContent.trim()
      }))
    }))
  );
  const monthData = selectData.find(item =>
    item.options.some(option =>
      monthNames.includes(option.text.toLowerCase()) ||
      hungarianMonthNames.includes(option.text.toLowerCase())
    )
  );
  const yearData = selectData.find(item =>
    item.options.length > 0 &&
    item.options.every(option => /^\d{4}$/.test(option.text))
  );

  if (!monthData || !yearData) {
    throw Error('A hónap- vagy évválasztó nem található.');
  }

  const monthSelect = selects.nth(monthData.index);
  const yearSelect = selects.nth(yearData.index);

  const selectedText = async locator =>
    (await locator.locator('option:checked').textContent() || '')
      .trim()
      .toLowerCase();

  const selectedYear = async locator =>
    (await locator.locator('option:checked').textContent() || '')
      .trim();

  for (let attempt = 0; attempt < 24; attempt++) {
    const currentMonth = await selectedText(monthSelect);
    const currentYear = await selectedYear(yearSelect);

    // A hónap select értéke profilfüggően 0- vagy 1-alapú, ezért nem a
    // technikai value-t hasonlítjuk. A kiválasztott felirat a mérvadó.
    if (targetMonths.includes(currentMonth) && currentYear === yearValue) return;

    await next.click();
    await page.waitForTimeout(700);
  }

  throw Error('A foglaló nem állt a keresett hónapra.');
}

async function calendarDates(page, monthKey) {
  return page.locator('td[data-id]').evaluateAll((nodes, key) =>
    nodes
      .filter(node => {
        const rect = node.getBoundingClientRect();
        const raw = String(node.getAttribute('data-id') || '');
        const parts = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw);
        const normalized = parts
          ? `${parts[1]}-${parts[2].padStart(2, '0')}-${parts[3].padStart(2, '0')}`
          : '';
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          node.classList.contains('selectable') &&
          !node.classList.contains('disabled') &&
          normalized.startsWith(key + '-')
        );
      })
      .map(node => node.getAttribute('data-id'))
      .filter(Boolean),
    monthKey
  );
}

async function clickCalendarDate(page, date) {
  const cells = await page.locator('td[data-id]').all();
  for (const cell of cells) {
    const raw = await cell.getAttribute('data-id');
    if (!raw) continue;
    try {
      if (normalizeBookingDate(raw) === date) {
        await cell.click({ timeout: profileTimeout });
        return;
      }
    } catch {
      // Másik hónap vagy hibás technikai cella; ezt kihagyjuk.
    }
  }
  throw Error('A megtalált szabad nap nem kattintható: ' + date);
}

async function firstAvailableDate(page) {
  const month = new Date(from.slice(0, 7) + '-01T00:00:00Z');

  while (month.toISOString().slice(0, 10) < until) {
    const monthKey = month.toISOString().slice(0, 7);
    await selectMonth(page, month);

    let dates = [];
    const deadline = Date.now() + profileTimeout;

    while (Date.now() < deadline) {
      dates = (await calendarDates(page, monthKey))
        .map(normalizeBookingDate);

      if (dates.length || await emptyMonth(page).count()) break;
      await page.waitForTimeout(250);
    }

    for (const date of dates) {
      if (date < from || date >= until) continue;

      await clickCalendarDate(page, date);

      const slots = page.locator('li.widgets-time-slot:visible');

      // A dátum kiválasztása után a szolgáltatás külön API-kérésből tölti be
      // az időpontokat. Fél másodperc nem elég; legfeljebb 20 másodpercig
      // várunk, de csak akkor tekintjük találatnak, ha valódi időpontgombák
      // megjelentek.
      const slotsDeadline = Date.now() + profileTimeout;
      while (Date.now() < slotsDeadline) {
        if (await slots.count()) return date;
        await page.waitForTimeout(250);
      }
    }

    month.setUTCMonth(month.getUTCMonth() + 1);
  }
  return null;
}

async function booking(
  page,
  url,
  room,
  fallback,
  record
) {
  await page.goto(url, {
    waitUntil: 'domcontentloaded',
    timeout: navigationTimeout
  });

  await continueBooking(page);

  if (room) {
    const select = visible(
      exactButton(page, 'Select')
    );

    await select.nth(room.index).click();

    if (
      await exactButton(page, 'Tovább').isVisible()
    ) {
      await continueBooking(page);
    }

    const chosen = page.locator(
      '#cart-location-container'
    ).getByText(room.label, { exact: true });

    await chosen.waitFor();
  }

  const date = await firstAvailableDate(page);

  console.log('    Szoba:', room?.label ?? fallback, '—', date ?? 'Nincs időpont a vizsgált időszakban');
  if (date) {
    record(room?.key ?? fallback, date);
  }
}

async function checkProfile(
  context,
  { name, path },
  incomplete
) {
  const result = {
    name,
    path,
    waitlistOnly: false,
    availability: {}
  };

  const page = await context.newPage();

  let profileKeys = [];

  const markIncomplete = keys => {
    for (
      const key of
      keys.length ? keys : Object.keys(clinics)
    ) {
      incomplete.add(key);
    }
  };

  const record = (key, date) => {
    if (
      key &&
      (
        !result.availability[key] ||
        date < result.availability[key]
      )
    ) {
      result.availability[key] = date;
    }
  };

  try {
    const response = await page.goto(
      site + path + '/',
      {
        waitUntil: 'domcontentloaded',
        timeout: navigationTimeout
      }
    );

    if (!response || !response.ok()) {
      throw Error('A profiloldal nem elérhető.');
    }

    await page.locator('h1').filter({
      hasText: name
    }).first().waitFor();

    const locations = await page.locator(
      '.open-time .location'
    ).allTextContents();

    profileKeys = clinicKeys(locations.join('\n'));

    const buttons = await page.locator(
      '.bp-booking a.bp-book-btn:visible'
    ).evaluateAll(nodes =>
      nodes.map(node => ({
        label: node.textContent.trim(),
        url: node.href,
        location:
          node.closest('.open-time')
            ?.querySelector('.location')
            ?.textContent.trim() || ''
      }))
    );

    const services = new Map();

    let hasWaitlist = false;
    let hasUnknownButton = false;

    for (const button of buttons) {
      const url = new URL(button.url);

      if (
        /várólist/i.test(button.label) &&
        url.pathname.includes('/widget/form/')
      ) {
        hasWaitlist = true;
        continue;
      }

      if (
        /online/i.test(button.label) &&
        url.pathname.includes('/widget/bookings/')
      ) {
        continue;
      }

      if (
        url.hostname === 'api.leadconnectorhq.com' &&
        url.pathname.startsWith('/booking/') &&
        url.pathname.includes('/sv/') &&
        !/online/i.test(button.label)
      ) {
        const keys = clinicKeys(button.location);

        if (!services.has(button.url)) {
          services.set(button.url, {
            url: button.url,
            label: button.label,
            keys
          });
        } else {
          const existing = services.get(button.url);

          existing.keys = [
            ...new Set([...existing.keys, ...keys])
          ];
        }

        continue;
      }

      // A nem foglalási célú tartalmi linkek nem hibák.
      // A foglalásra utaló, de ismeretlen linkek továbbra is hibát jeleznek.
      const bookingLike =
        /leadconnectorhq\.com$|gohighlevel\.com$/i.test(url.hostname) ||
        /(?:^|\/)(?:booking|bookings|calendar|appointment|form|foglalas|idopont)(?:\/|$)/i.test(url.pathname) ||
        /foglal|időpont|konzultáci|teráp|ülés|várólist|jelentkez|booking|appointment/i.test(button.label);

      if (!bookingLike) {
        console.log(name, 'Tartalmi gomb kihagyva:', button.label);
        continue;
      }

      hasUnknownButton = true;

      console.warn(
        name,
        'Ismeretlen foglalógomb:',
        button.label
      );
    }

    if (hasUnknownButton) {
      markIncomplete(profileKeys);
    }

    result.waitlistOnly =
      services.size === 0 && hasWaitlist;

    if (!services.size) {
      console.log(
        name,
        result.waitlistOnly
          ? 'Csak várólista.'
          : 'Nincs személyes foglalógomb.'
      );

      return result;
    }

    console.log(
      name,
      'Személyes szolgáltatások:',
      services.size
    );

    for (const service of services.values()) {
      const keys = service.keys.length
        ? service.keys
        : profileKeys;

      console.log('  Szolgáltatás:', service.label);

      try {
        await page.goto(service.url, {
          waitUntil: 'domcontentloaded',
          timeout: navigationTimeout
        });

        await continueBooking(page);

        const select = visible(
          exactButton(page, 'Select')
        );

        const date = page.locator(
          'td.selectable[data-id]'
        );

        await select.first()
          .or(date)
          .or(emptyMonth(page))
          .first()
          .waitFor();

        const rooms = await select.evaluateAll(
          buttons => buttons.map(button => {
            for (
              let row = button.parentElement;
              row;
              row = row.parentElement
            ) {
              const labels = row.innerText
                .split('\n')
                .map(s => s.trim())
                .filter(s => /szoba/i.test(s));

              if (labels.length === 1) {
                return labels[0];
              }

              if (labels.length > 1) {
                break;
              }
            }

            return '';
          })
        );

        if (!rooms.length) {
          if (keys.length !== 1) {
            throw Error(
              'A rendelő nem azonosítható egyértelműen.'
            );
          }

          const value = await firstAvailableDate(page);

          console.log('    Rendelő:', keys[0], '—', value ?? 'Nincs időpont a vizsgált időszakban');
          if (value) {
            record(keys[0], value);
          }
        }

        for (const [index, label] of rooms.entries()) {
          const roomKeys = clinicKeys(label);

          if (roomKeys.length !== 1) {
            markIncomplete(keys);

            console.error(
              name,
              'Ismeretlen szoba:',
              label
            );

            continue;
          }

          const key = roomKeys[0];

          const room = {
            index,
            key,
            label
          };

          try {
            try {
              await booking(
                page,
                service.url,
                room,
                null,
                record
              );
            } catch (error) {
              if (error.name !== 'TimeoutError') {
                throw error;
              }

              console.warn(
                name,
                label,
                'Időtúllépés, újrapróbálás.'
              );

              await booking(
                page,
                service.url,
                room,
                null,
                record
              );
            }
          } catch (error) {
            incomplete.add(key);

            console.error(
              name,
              label,
              error.message
            );
          }
        }
      } catch (error) {
        markIncomplete(keys);

        console.error(
          name,
          service.label,
          error.message
        );
      }
    }
  } catch (error) {
    markIncomplete(profileKeys);

    console.error(name, error.message);
  } finally {
    await page.close();
  }

  return result;
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.BP_CHROMIUM
  });

  try {
    const context = await browser.newContext({
      timezoneId: 'Europe/Budapest'
    });

    context.setDefaultTimeout(profileTimeout);
    context.setDefaultNavigationTimeout(navigationTimeout);

    const profiles = await discoverProfiles(context);

    const incomplete = new Set();

    const selectedPath = process.argv[2];

    const selected = selectedPath
      ? profiles.filter(
          profile => profile.path === selectedPath
        )
      : profiles;

    if (!selected.length) {
      throw Error(
        'Ismeretlen profil: ' + selectedPath
      );
    }

    const results = Array(selected.length);
    let failedProfiles = 0;
    let nextIndex = 0;

    // Négy párhuzamos profil-ellenőrzés jelentősen rövidíti a futást,
    // de nem indítunk korlátlan számú böngészőoldalt egyszerre.
    const worker = async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= selected.length) return;

        const profile = selected[index];
        console.log(
          `[${index + 1}/${selected.length}] ${profile.name}`
        );

        const profileIncomplete = new Set();

        let result;
        let bestIncomplete = null;
        let bestAvailability = -1;

        for (let attempt = 1; attempt <= profileAttempts; attempt++) {
          const attemptIncomplete = new Set();
          const candidate = await checkProfile(
            context,
            profile,
            attemptIncomplete
          );
          const availabilityCount = Object.keys(candidate.availability).length;

          if (
            !result ||
            attemptIncomplete.size < bestIncomplete.size ||
            (
              attemptIncomplete.size === bestIncomplete.size &&
              availabilityCount > bestAvailability
            )
          ) {
            result = candidate;
            bestIncomplete = attemptIncomplete;
            bestAvailability = availabilityCount;
          }

          if (!attemptIncomplete.size) break;

          if (attempt < profileAttempts) {
            console.warn(
              profile.name,
              `Hiányos ellenőrzés (${attempt}/${profileAttempts}), újrapróbálás.`
            );
            await new Promise(resolve => setTimeout(resolve, retryDelay));
          }
        }

        for (const key of bestIncomplete) {
          profileIncomplete.add(key);
        }

        if (profileIncomplete.size) {
          failedProfiles++;
        }

        for (const key of profileIncomplete) {
          incomplete.add(key);
        }

        results[index] = result;
      }
    };

    const workerCount = Math.min(2, selected.length);
    await Promise.all(
      Array.from({ length: workerCount }, () => worker())
    );

    console.log('--- ÖSSZESÍTÉS ---');

    console.log(
      'Felismert munkatársak:',
      profiles.length
    );

    console.log(
      'Ellenőrzött profilok:',
      results.length
    );

    console.log(
      'Hiányosan ellenőrzött profilok:',
      failedProfiles
    );

    console.log(
      'Várólistás profilok:',
      results.filter(p => p.waitlistOnly).length
    );

    console.log(
      'Szabad időponttal rendelkező munkatársak:',
      results.filter(
        p => Object.keys(p.availability).length
      ).length
    );

    const availableProfiles = results.filter(
      p => Object.keys(p.availability).length
    ).length;

    if (!availableProfiles) {
      throw Error(
        'Egyetlen szabad időpontot sem sikerült igazolni; a meglévő közzétett lista érintetlen marad.'
      );
    }

    console.log(
      'Érintett rendelők:',
      [...incomplete]
    );

    const output = join(
      __dirname,
      selectedPath
        ? 'bp-kereso-adatok-celzott.json'
        : 'bp-kereso-adatok-bovitett.json'
    );

    await writeFile(
      output + '.tmp',
      JSON.stringify({
        from,
        until,
        incomplete: [...incomplete],
        failedProfiles,
        discoveredProfiles: profiles.length,
        profiles: results
      }, null, 2) + '\n'
    );

    await rename(output + '.tmp', output);

    console.log(output);

  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
