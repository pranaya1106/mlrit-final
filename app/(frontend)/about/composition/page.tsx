import type { Metadata } from 'next';
import PageHeader from '@/components/PageHeader';
import AboutQuickNav from '@/components/AboutQuickNav';
import { getAllFaculty } from '@/lib/faculty-store';
import { DEPARTMENTS } from '@/lib/departments';
import CompositionView, { type HodEntry } from './CompositionView';

export const metadata: Metadata = {
  title: 'Composition — MLRIT',
  description: 'The Deans, Associate Deans and Heads of Department of MLR Institute of Technology.',
};

const clean = (n: string) => n.replace(/\s+/g, ' ').trim();

export default async function CompositionPage() {
  const faculty = await getAllFaculty();
  const order = DEPARTMENTS.map((d) => d.slug);
  const hods: HodEntry[] = faculty
    .filter((f) => f.isHod)
    .sort((a, b) => order.indexOf(a.department) - order.indexOf(b.department))
    .map((f) => {
      const d = DEPARTMENTS.find((x) => x.slug === f.department);
      return {
        dept: d?.short ?? f.department.toUpperCase(),
        name: clean(f.name),
        designation: f.designation,
        img: f.image,
      };
    });

  return (
    <>
      <PageHeader
        eyebrow="About MLRIT"
        title="Our"
        italic="Composition."
        dek="The Deans, Associate Deans and Heads of Department who lead MLR Institute of Technology."
        crumbs={[{ label: 'Home', href: '/' }, { label: 'About', href: '/about' }, { label: 'Composition' }]}
        variant="green"
      />
      <AboutQuickNav active="/about/composition" />
      <CompositionView hods={hods} />
    </>
  );
}
