import { configureStore } from '@reduxjs/toolkit';
import authReducer from '../features/auth/authSlice';
import courseReducer from '../features/courses/courseSlice';
import batchReducer from '../features/batches/batchSlice';
import adminUserReducer from '../features/adminUsers/adminUserSlice';
import moduleReducer from '../features/modules/moduleSlice';
import lessonReducer from '../features/lessons/lessonSlice';
import lessonProgressReducer from '../features/lessonProgress/lessonProgressSlice';
import certificateReducer from '../features/certificates/certificateSlice';
import enrollmentReducer from '../features/enrollments/enrollmentSlice';
import rbacReducer from '../features/rbac/rbacSlice';
import assessmentReducer from '../features/assessments/assessmentSlice';
import searchReducer from '../features/search/searchSlice';
import notificationReducer from '../features/preferenceNotification/preferenceNotificationSlice'; 
import codeExecutionReducer from '../features/codeExecution/codeExecutionSlice';

import enrollmentsReducer from '../features/enrollments/enrollmentSlice'
import modulesReducer from '../features/modules/moduleSlice'
import lessonsReducer from '../features/lessons/lessonSlice'
import lessonProgressReducer from '../features/lessonProgress/lessonProgressSlice'
import assessmentsReducer from '../features/assessments/assessmentSlice'
import certificatesReducer from '../features/certificates/certificateSlice'
import notificationsReducer from '../features/preferenceNotification/preferenceNotificationSlice'

import searchReducer from '../features/search/searchSlice'

export const store = configureStore({
  reducer: {
    auth: authReducer,
    courses: courseReducer,
    enrollments: enrollmentReducer,
    batches: batchReducer,
    adminUsers: adminUserReducer,
    modules: moduleReducer,
    lessons: lessonReducer,
    lessonProgress: lessonProgressReducer,
    certificates: certificateReducer,
    rbac: rbacReducer,
    assessments: assessmentReducer,
    search: searchReducer,
    notifications: notificationReducer, 
     codeExecution: codeExecutionReducer, 
    enrollments: enrollmentsReducer,
    modules: modulesReducer,
    lessons: lessonsReducer,
    lessonProgress: lessonProgressReducer,
    assessments: assessmentsReducer,
    certificates: certificatesReducer,
    notifications: notificationsReducer,
    search: searchReducer,
  },
});