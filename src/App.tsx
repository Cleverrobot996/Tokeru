import { createHashRouter, RouterProvider } from "react-router-dom";
import Shell from "./components/Shell";
import HomePage from "./pages/HomePage";
import ExamPage from "./pages/ExamPage";
import BankPage from "./pages/BankPage";
import AnswersPage from "./pages/AnswersPage";
import ResultPage from "./pages/ResultPage";
import RecordsPage from "./pages/RecordsPage";
import MistakesPage from "./pages/MistakesPage";
import ImportPage from "./pages/ImportPage";
import SettingsPage from "./pages/SettingsPage";

/**
 * 使用数据路由器，让练习页可以在离开前拦截浏览器后退/侧栏跳转并先完成保存。
 * 仍是 HashRouter 的 URL 形态（#/attempts/1），不改变桌面端深链。
 */
export const router = createHashRouter([
  {
    element: <Shell />,
    children: [
      { index: true, element: <HomePage /> },
      { path: "/sets/:setId/exam", element: <ExamPage /> },
      { path: "/exam/:attemptId", element: <ExamPage /> },
      { path: "/sets/:setId/answers", element: <AnswersPage /> },
      { path: "/bank", element: <BankPage /> },
      { path: "/attempts/:attemptId", element: <ResultPage /> },
      { path: "/records", element: <RecordsPage /> },
      { path: "/mistakes", element: <MistakesPage /> },
      { path: "/import", element: <ImportPage /> },
      { path: "/settings", element: <SettingsPage /> },
      { path: "*", element: <HomePage /> },
    ],
  },
]);

export default function App() {
  return <RouterProvider router={router} />;
}
