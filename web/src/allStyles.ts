// Every style sheet, in one fixed order. Screens load their code when they are opened (admin/screens.tsx), but the
// styles stay together: which rule wins depends on the order they come in, and that must not depend on which screen was
// opened first. A new style sheet is added here as well as in the screen that uses it (web screens share classes).
import './admin/check-forms.css';
import './install/install.css';
import './tour/tour.css';
import './admin/dashboard.css';
import './admin/binders.css';
import './doc-viewer.css';
import './admin/reports.css';
import './reading/reader.css';
import './admin/reading.css';
import './admin/admin.css';
import './admin/approvals.css';
import './admin/courses.css';
import './admin/reminders.css';
import './admin/notices.css';
import './admin/rotations.css';
import './admin/calendar.css';
import './theme.css';
import './styles.css';
