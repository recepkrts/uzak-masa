import type { DesktopApi } from '../shared/api.ts';

const { desktop } = window as unknown as { desktop: DesktopApi };
const query = new URLSearchParams(location.search);
const verb = query.get('access') === 'control' ? 'kontrol ediyor' : 'ekranı izliyor';

document.getElementById('who')!.textContent = `${query.get('name') ?? ''} ${verb}`;
document.getElementById('detail')!.textContent = query.get('id');
document.getElementById('stop')!.addEventListener('click', () => { void desktop.end(); });
