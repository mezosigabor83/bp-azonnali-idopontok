const { mkdirSync, copyFileSync, writeFileSync } = require('node:fs');
const data = require('./bp-kereso-adatok-bovitett.json');
const clinics = ['haller', 'bartok', 'aradi', 'pesti'];
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Budapest' }).format(new Date());

if (data.from !== today || !Array.isArray(data.profiles) ||
    !Number.isInteger(data.discoveredProfiles) || data.discoveredProfiles < 30 ||
    data.profiles.length !== data.discoveredProfiles ||
    new Set(data.profiles.map(p => p.path)).size !== data.profiles.length) {
  throw new Error('A futás nem adott teljes, friss munkatárslistát.');
}
if (!Array.isArray(data.incomplete) ||
    !data.incomplete.every(key => clinics.includes(key)) ||
    !Number.isInteger(data.failedProfiles) || data.failedProfiles < 0 ||
    data.failedProfiles > data.profiles.length ||
    (data.failedProfiles === 0) !== (data.incomplete.length === 0)) {
  throw new Error('Érvénytelen ellenőrzési összesítés.');
}
if (data.failedProfiles > 2) {
  throw new Error('Három vagy több hiányosan ellenőrzött profil. Az előző lista marad elérhető.');
}
if (data.failedProfiles > 0) {
  console.warn('Részleges frissítés:', data.failedProfiles, 'profil. Érintett rendelők:', data.incomplete.join(', '));
}
mkdirSync('public', { recursive: true });
copyFileSync('index.html', 'public/index.html');
writeFileSync('public/adatok.json', JSON.stringify({ ...data, checkedAt: new Date().toISOString() }));
