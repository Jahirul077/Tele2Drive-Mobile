import './ui/styles.css';
import { startApp } from './ui/app.js';

startApp().catch((err) => {
  console.error('MeghSilo startup failed:', err);
});
