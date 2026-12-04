import React, { createContext, useState, useContext, useEffect } from 'react';
import axios from 'axios';
import API_URL from '../config/api';
import { setSessionCookie, clearSessionCookie } from '../utils/sessionCookie';

const AuthContext = createContext();

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const token = localStorage.getItem('token');
    if (token) {
      axios.defaults.headers.common['Authorization'] = `Bearer ${token}`;
      fetchUser();
    } else {
      setLoading(false);
    }
  }, []);

  // While logged in, send a lightweight "still here" heartbeat so admins can see
  // when a user was last active. Fire-and-forget: any failure is ignored and
  // never affects the user (booking/checkout/etc. are completely untouched).
  useEffect(() => {
    if (!user?._id) return;
    const ping = () => { axios.post(`${API_URL}/api/users/heartbeat`).catch(() => {}); };
    ping(); // stamp immediately on login / return to the site
    const id = setInterval(ping, 60000); // and once a minute while open
    return () => clearInterval(id);
  }, [user?._id]);

  const fetchUser = async () => {
    try {
      const response = await axios.get(`${API_URL}/api/auth/me`);
      setUser(response.data);
      setSessionCookie(response.data);
    } catch (error) {
      localStorage.removeItem('token');
      delete axios.defaults.headers.common['Authorization'];
      clearSessionCookie();
    } finally {
      setLoading(false);
    }
  };

  const login = async (email, password) => {
    const response = await axios.post(`${API_URL}/api/auth/login`, { email, password });
    const { token, user, deactivated } = response.data;

    localStorage.setItem('token', token);
    axios.defaults.headers.common['Authorization'] = `Bearer ${token}`;

    // If account is deactivated, don't set user yet - let Login page handle it
    if (deactivated) {
      const error = new Error('Account is deactivated');
      error.deactivated = true;
      error.token = token;
      error.user = user;
      throw error;
    }

    // Fetch full user data (login response only has basic fields, missing driverLicense etc.)
    const fullUser = await axios.get(`${API_URL}/api/auth/me`);
    setUser(fullUser.data);
    setSessionCookie(fullUser.data);
    return fullUser.data;
  };

  const reactivateAndLogin = async (token) => {
    axios.defaults.headers.common['Authorization'] = `Bearer ${token}`;
    await axios.post(`${API_URL}/api/users/account/reactivate`);
    const response = await axios.get(`${API_URL}/api/auth/me`);
    setUser(response.data);
    setSessionCookie(response.data);
    return response.data;
  };

  // Reads a campaign/influencer referral tag saved in the browser when the user
  // first landed from a tagged link (e.g. ?ref=alexprofits). Defensive: if
  // storage is blocked or empty it just returns undefined and signup proceeds
  // normally. Affects nothing beyond marketing attribution.
  const readCampaignRef = () => {
    try { return localStorage.getItem('rentufs_campaign_ref') || undefined; }
    catch (e) { return undefined; }
  };
  const clearCampaignRef = () => {
    try { localStorage.removeItem('rentufs_campaign_ref'); } catch (e) { /* non-critical */ }
  };

  const register = async (userData) => {
    const campaignRef = readCampaignRef();
    const response = await axios.post(`${API_URL}/api/auth/register`, {
      ...userData,
      ...(campaignRef ? { campaignRef } : {})
    });
    clearCampaignRef();
    const { token, user } = response.data;

    localStorage.setItem('token', token);
    axios.defaults.headers.common['Authorization'] = `Bearer ${token}`;

    // Fetch full user data (register response only has basic fields, missing driverLicense etc.)
    const fullUser = await axios.get(`${API_URL}/api/auth/me`);
    setUser(fullUser.data);
    setSessionCookie(fullUser.data);

    return fullUser.data;
  };

  // Sign in with a Google ID token (credential). If the account doesn't exist
  // yet, the server responds with { needsUserType: true } so the caller can
  // prompt for driver/host/both and call this again with userType supplied.
  const googleLogin = async (credential, userType) => {
    const campaignRef = readCampaignRef();
    const response = await axios.post(`${API_URL}/api/auth/google`, {
      credential,
      userType,
      ...(campaignRef ? { campaignRef } : {})
    });

    if (response.data.needsUserType) {
      return { needsUserType: true };
    }

    // New account created successfully — clear the saved tag so it can't attach
    // to a different person later on the same browser. (Harmless for returning
    // users; the server only applies it when creating a brand-new account.)
    clearCampaignRef();

    const { token, user, deactivated } = response.data;

    localStorage.setItem('token', token);
    axios.defaults.headers.common['Authorization'] = `Bearer ${token}`;

    if (deactivated) {
      const error = new Error('Account is deactivated');
      error.deactivated = true;
      error.token = token;
      error.user = user;
      throw error;
    }

    const fullUser = await axios.get(`${API_URL}/api/auth/me`);
    setUser(fullUser.data);
    setSessionCookie(fullUser.data);
    return fullUser.data;
  };

  const logout = () => {
    localStorage.removeItem('token');
    delete axios.defaults.headers.common['Authorization'];
    clearSessionCookie();
    setUser(null);
  };

  const forgotPassword = async (email) => {
    const response = await axios.post(`${API_URL}/api/auth/forgot-password`, { email });
    return response.data;
  };

  const verifyResetToken = async (token) => {
    const response = await axios.get(`${API_URL}/api/auth/verify-reset-token/${token}`);
    return response.data;
  };

  const resetPassword = async (token, password) => {
    const response = await axios.post(`${API_URL}/api/auth/reset-password`, { token, password });
    return response.data;
  };

  const updateUserType = async (userType) => {
    const response = await axios.put(`${API_URL}/api/users/profile`, { userType });
    setUser(response.data);
    return response.data;
  };

  const refreshUser = async () => {
    try {
      const response = await axios.get(`${API_URL}/api/auth/me`);
      setUser(response.data);
      return response.data;
    } catch (error) {
      console.error('Failed to refresh user:', error);
    }
  };

  const value = {
    user,
    setUser,
    login,
    googleLogin,
    reactivateAndLogin,
    register,
    logout,
    forgotPassword,
    verifyResetToken,
    resetPassword,
    updateUserType,
    refreshUser,
    loading,
    isAuthenticated: !!user
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
