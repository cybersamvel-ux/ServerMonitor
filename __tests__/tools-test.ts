import { ALL_TOOLS, dashboardLayout, TOOL_SECTIONS } from '@/lib/tools';

const empty = { favorites: [], hidden: [], sectionOrder: [], collapsed: [] };

describe('server screen tools', () => {
  it('puts every tool in a known section, once', () => {
    const paths = ALL_TOOLS.map((t) => t.path);
    expect(new Set(paths).size).toBe(paths.length);
    for (const t of ALL_TOOLS) expect(TOOL_SECTIONS.map((s) => s.id)).toContain(t.section);
  });

  it('shows favourites first, in order, and leaves them out of the sections', () => {
    const l = dashboardLayout(ALL_TOOLS, { ...empty, favorites: ['files', 'terminal'] });
    expect(l.favorites.map((t) => t.path)).toEqual(['files', 'terminal']);
    const inSections = l.sections.flatMap((s) => s.tools.map((t) => t.path));
    expect(inSections).not.toContain('files');
    expect(inSections).not.toContain('terminal');
  });

  it('hides hidden tools and drops sections left empty', () => {
    const net = ALL_TOOLS.filter((t) => t.section === 'net').map((t) => t.path);
    const l = dashboardLayout(ALL_TOOLS, { ...empty, hidden: net });
    expect(l.sections.map((s) => s.id)).not.toContain('net');
  });

  it('follows the section order and folding', () => {
    const l = dashboardLayout(ALL_TOOLS, {
      ...empty,
      sectionOrder: ['tools', 'watch'],
      collapsed: ['watch'],
    });
    expect(l.sections.slice(0, 2).map((s) => [s.id, s.collapsed])).toEqual([
      ['tools', false],
      ['watch', true],
    ]);
  });

  it('skips favourites the server does not have', () => {
    const noDocker = ALL_TOOLS.filter((t) => t.path !== 'docker');
    const l = dashboardLayout(noDocker, { ...empty, favorites: ['docker', 'files'] });
    expect(l.favorites.map((t) => t.path)).toEqual(['files']);
  });

  it('searches every tool, hidden ones too', () => {
    const l = dashboardLayout(ALL_TOOLS, { ...empty, hidden: ['ssl'] }, 'ssl');
    expect(l.results?.map((t) => t.path)).toEqual(['ssl']);
  });
});
