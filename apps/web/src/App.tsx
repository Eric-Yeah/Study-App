import { useEffect, type ReactNode } from 'react';
import { HashRouter, Link, Navigate, Outlet, Route, Routes, useLocation, useNavigationType } from 'react-router-dom';
import { AuthProvider, useAuth } from './lib/auth';
import { ExamEditor } from './pages/ExamEditor';
import { ExamCorrect } from './pages/ExamCorrect';
import { ExamReviewPage } from './pages/ExamReviewPage';
import { PracticeNew } from './pages/PracticeNew';
import { PracticeView } from './pages/PracticeView';
import { RubricPage } from './pages/RubricPage';
import { Weaknesses } from './pages/Weaknesses';
import { Abitur } from './pages/Abitur';
import { Cards } from './pages/Cards';
import { Homework, Worksheets } from './pages/Homework';
import { Exams } from './pages/Exams';
import { Corrections, PracticeExams } from './components/exam/Corrections';
import { SectionTabs } from './components/SectionTabs';
import { QuickAdd } from './components/QuickAdd';
import { TimerPill } from './components/TimerPill';
import { PhoneNav } from './components/PhoneNav';
import { locate, mainAreasFor, settingsAreaFor } from './nav';
import { ByMode } from './components/ByMode';
import { useMode } from './lib/mode';
import { Deadlines } from './pages/Deadlines';
import { Modules } from './pages/Modules';
import { Schedule } from './pages/Schedule';
import { StudyGrades } from './pages/StudyGrades';
import { Tasks } from './pages/Tasks';
import { StudyProfilePage } from './pages/StudyProfilePage';
import { Grades } from './pages/Grades';
import { StylePage } from './pages/StylePage';
import { Focus } from './pages/Focus';
import { LanisImport } from './pages/LanisImport';
import { Login } from './pages/Login';
import { Notes } from './pages/Notes';
import { Onboarding } from './pages/Onboarding';
import { ReleaseNotes } from './components/ReleaseNotes';
import { LanisAutoProvider } from './lib/lanisAuto';
import { ClaudeSync } from './components/ClaudeSync';
import { PushSync } from './components/PushSync';
import { UpdateManager } from './components/UpdateManager';
import { Plan } from './pages/Plan';
import { Settings } from './pages/Settings';
import { Review } from './pages/Review';
import { Subjects } from './pages/Subjects';
import { Today } from './pages/Today';
import { NewPassword } from './pages/NewPassword';
import { SplashScreen } from './components/SplashScreen';
import { AccountGate } from './components/AccountGate';
import { RequireAi } from './components/RequireAi';
import { ErrorBoundary } from './components/ErrorBoundary';
import { StoreProvider, useStore } from './state/store';
import { TimerProvider } from './timer/TimerProvider';

const LOGO = `${import.meta.env.BASE_URL}favicon.svg`;

/** Seitenleiste auf iPad und Mac: alle Bereiche, Einstellungen unten. Am Handy gilt PhoneNav. */
function SidebarItems() {
  const { pathname } = useLocation();
  const current = locate(pathname).area;
  const { mode } = useMode();
  return (
    <>
      {[...mainAreasFor(mode), settingsAreaFor(mode)].map(({ id, to, label, icon: Icon }) => (
        <Link
          key={id}
          to={to}
          aria-current={current === id ? 'page' : undefined}
          className={`nav-link${current === id ? ' active' : ''}${id === 'einstellungen' ? ' nav-settings' : ''}`}
        >
          <Icon size={20} aria-hidden="true" />
          <span>{label}</span>
        </Link>
      ))}
    </>
  );
}

/** Seiten, auf denen der Knopf „Schnell hinzufügen“ schwebt (nicht dort, wo unten Bedienelemente liegen, zum Beispiel in Lernrunden). */
const QUICK_ADD_ROUTES = ['/', '/fokus', '/plan', '/rueckblick', '/notizen', '/klausuren', '/stundenplan', '/fristen'];
/** Dort nur auf iPad und Mac: am Handy lägen Start und Überspringen des Timers unter dem Knopf. */
const QUICK_ADD_NOT_ON_PHONE = ['/fokus'];

/** Neue Seite beginnt oben (sonst landet man nach einem Tipp in der Leiste mitten in der Seite); Zurück lässt den Browser die Stelle wählen. */
function ScrollToTop() {
  const { pathname } = useLocation();
  const type = useNavigationType();
  useEffect(() => {
    if (type !== 'POP') window.scrollTo(0, 0);
  }, [pathname, type]);
  return null;
}

function Layout() {
  const { state, syncError } = useStore();
  const location = useLocation();
  if (!state.onboarded) return <Navigate to="/start" replace />;
  return (
    <div className="app">
      <ScrollToTop />
      <nav className="sidebar" aria-label="Hauptnavigation">
        <div className="brand">
          <img src={LOGO} alt="" width={30} height={30} />
          Study App
        </div>
        <SidebarItems />
      </nav>
      <UpdateManager />
      <PushSync />
      <ClaudeSync />
      <ReleaseNotes />
      <main className="main">
        {syncError && (
          <p className="notice" role="alert">
            Änderungen konnten nicht gespeichert werden: {syncError}
          </p>
        )}
        <TimerPill />
        <SectionTabs />
        <ErrorBoundary key={location.pathname}>
          <Outlet />
        </ErrorBoundary>
      </main>
      {QUICK_ADD_ROUTES.includes(location.pathname) && <QuickAdd notOnPhone={QUICK_ADD_NOT_ON_PHONE.includes(location.pathname)} />}
      <PhoneNav />
    </div>
  );
}

function StartGate() {
  const { state } = useStore();
  if (state.onboarded) return <Navigate to="/" replace />;
  return <Onboarding />;
}

function AuthGate({ children }: { children: ReactNode }) {
  const { user, loading, recovering, finishRecovery } = useAuth();
  if (loading) return <SplashScreen />;
  if (!user) return <Login />;
  if (recovering) return <NewPassword onDone={finishRecovery} />;
  return (
    <StoreProvider key={user.id} userId={user.id}>
      <AccountGate>
        <LanisAutoProvider>{children}</LanisAutoProvider>
      </AccountGate>
    </StoreProvider>
  );
}

export function App() {
  return (
    <AuthProvider>
      <AuthGate>
      <TimerProvider>
        <HashRouter>
          <Routes>
            <Route path="/start" element={<StartGate />} />
            <Route element={<Layout />}>
              <Route index element={<Today />} />
              <Route path="fokus" element={<Focus />} />
              <Route path="plan" element={<Plan />} />
              <Route path="notizen" element={<Notes />} />
              <Route path="karten" element={<Cards />} />
              <Route path="hausaufgaben" element={<ByMode school={<Homework />} uni={<Tasks />} />} />
              <Route path="arbeitsblaetter" element={<ByMode school={<Worksheets />} uni={<Navigate to="/hausaufgaben" replace />} />} />
              <Route path="klausuren" element={<Exams />} />
              <Route path="rueckblick" element={<Review />} />
              <Route path="faecher" element={<ByMode school={<Subjects />} uni={<Modules />} />} />
              <Route path="abitur" element={<ByMode school={<Abitur />} uni={<Navigate to="/noten" replace />} />} />
              <Route path="noten" element={<ByMode school={<Grades />} uni={<StudyGrades />} />} />
              <Route path="studiengang" element={<StudyProfilePage />} />
              <Route path="stundenplan" element={<Schedule />} />
              <Route path="fristen" element={<Deadlines />} />
              <Route path="einstellungen" element={<Settings />} />
              <Route path="import" element={<ByMode school={<LanisImport />} uni={<Navigate to="/plan" replace />} />} />
              <Route path="klausur/neu" element={<ExamEditor key="new" />} />
              <Route path="klausur/:id" element={<ExamEditor />} />
              <Route path="korrektur" element={<Corrections />} />
              <Route path="korrektur/uebung" element={<PracticeExams />} />
              <Route path="korrektur/neu" element={<RequireAi feature="correct"><ExamCorrect /></RequireAi>} />
              <Route path="korrektur/schwaechen" element={<Weaknesses />} />
              <Route path="korrektur/stil/:subjectId" element={<RequireAi feature="style"><StylePage /></RequireAi>} />
              <Route path="korrektur/uebung/neu" element={<RequireAi feature="practice"><PracticeNew /></RequireAi>} />
              <Route path="korrektur/uebung/:id" element={<PracticeView />} />
              <Route path="korrektur/muster/:subjectId" element={<RequireAi feature="correct"><RubricPage /></RequireAi>} />
              <Route path="korrektur/:id" element={<ExamReviewPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Route>
          </Routes>
        </HashRouter>
      </TimerProvider>
      </AuthGate>
    </AuthProvider>
  );
}
