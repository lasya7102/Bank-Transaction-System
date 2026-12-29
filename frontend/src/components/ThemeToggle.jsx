import { Moon, Sun } from 'lucide-react';
import { useTheme } from '../context/ThemeContext';

export default function ThemeToggle() {
  const { theme, toggle } = useTheme();
  const next = theme === 'dark' ? 'light' : 'dark';
  return (
    <button onClick={toggle} aria-label={`Switch to ${next} mode`}
      className="flex items-center gap-2 rounded-md px-3 py-2 text-sm text-ink-soft hover:bg-paper hover:text-ink transition-colors w-full">
      {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
      {theme === 'dark' ? 'Light mode' : 'Dark mode'}
    </button>
  );
}
