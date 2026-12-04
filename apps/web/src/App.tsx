import React from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { useAuth } from "./auth";
import Login from "./pages/Login";
import Dashboard from "./pages/Dashboard";
import Editor from "./pages/Editor";
import Users from "./pages/Users";

const Protected: React.FC<{ children: React.ReactElement; admin?: boolean }> = ({ children, admin }) => {
  const { user, loading } = useAuth();
  const loc = useLocation();
  if (loading) return <div className="center">Memuat…</div>;
  if (!user) return <Navigate to="/login" replace state={{ from: loc.pathname }} />;
  if (admin && user.role !== "admin") return <Navigate to="/" replace />;
  return children;
};

const App: React.FC = () => (
  <Routes>
    <Route path="/login" element={<Login />} />
    <Route path="/" element={<Protected><Dashboard /></Protected>} />
    <Route path="/users" element={<Protected admin><Users /></Protected>} />
    <Route path="/d/:id" element={<Protected><Editor /></Protected>} />
    <Route path="*" element={<Navigate to="/" replace />} />
  </Routes>
);

export default App;
