import Collections from '../collections';
import { Footer } from './footer';

export default function Homepage() {
  return (
    <div className="max-w-screen-xl mx-auto px-4 sm:px-6">
      <main className="pt-10 sm:pt-16 min-h-[75vh]">
        <h1 className="sr-only">Collection rankings</h1>
        <Collections />
      </main>
      <Footer />
    </div>
  );
}
