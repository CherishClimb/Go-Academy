import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import {
  adminUpdateUser,
  setStudentStatus,
  setUserRole,
  subscribeToUsers,
} from '../services/authService';
import {
  addStudentToClass,
  createClass,
  deleteClass,
  removeStudentFromClass,
  subscribeToClassesForUser,
  transferStudentBetweenClasses,
  updateClass,
} from '../services/classService';
import {
  DEFAULT_HOME_HUB_CONFIG,
  saveHomeHubConfig,
  subscribeToHomeHubConfig,
  type HomeHubConfigDoc,
} from '../services/homeHubService';
import type {
  ClassDoc,
  CurriculumTier,
  UserProfile,
  UserRole,
} from '../types/models';

type AdminTab = 'users' | 'classes';
type UserFilter = 'all' | 'pending' | 'student' | 'teacher' | 'admin';
type ClassFilter = 'active' | 'archived' | 'all';

const TIER_OPTIONS: CurriculumTier[] = [
  'beginner',
  '15k-9k',
  '8k-4k',
  '3k-1k',
  '1d-3d',
];

export function AdminPage() {
  const { profile } = useAuth();
  const { locale, t, tierLabel, roleLabel, statusLabel } = useI18n();

  const [activeTab, setActiveTab] = useState<AdminTab>('users');
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [classes, setClasses] = useState<ClassDoc[]>([]);
  const [hubConfig, setHubConfig] = useState<HomeHubConfigDoc>(
    DEFAULT_HOME_HUB_CONFIG
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackIsError, setFeedbackIsError] = useState(false);
  const [busy, setBusy] = useState(false);

  const [userSearch, setUserSearch] = useState('');
  const [userFilter, setUserFilter] = useState<UserFilter>('all');
  const [editingUid, setEditingUid] = useState<string | null>(null);
  const [editDisplayName, setEditDisplayName] = useState('');
  const [editRank, setEditRank] = useState('');

  const [classSearch, setClassSearch] = useState('');
  const [classFilter, setClassFilter] = useState<ClassFilter>('active');
  const [showCreateClass, setShowCreateClass] = useState(false);
  const [newClassName, setNewClassName] = useState('');
  const [newClassTier, setNewClassTier] = useState<CurriculumTier>('beginner');
  const [newClassTeacherId, setNewClassTeacherId] = useState('');
  const [newClassZoom, setNewClassZoom] = useState('');
  const [newClassIgsNote, setNewClassIgsNote] = useState('');
  const [newClassJoinCode, setNewClassJoinCode] = useState('');
  const [confirmDeleteClassId, setConfirmDeleteClassId] = useState<string | null>(
    null
  );

  const [transferStudentUid, setTransferStudentUid] = useState('');
  const [transferFromClassId, setTransferFromClassId] = useState('');
  const [transferToClassId, setTransferToClassId] = useState('');
  const [rowClassSelect, setRowClassSelect] = useState<Record<string, string>>(
    {}
  );

  useEffect(() => {
    if (!profile) return;
    setNewClassTeacherId((prev) => prev || profile.uid);
    setLoadError(null);

    const unsubUsers = subscribeToUsers(
      (list) => setUsers(list),
      (err) => setLoadError(`Users query error: ${err.message}`)
    );
    const unsubClasses = subscribeToClassesForUser(
      profile,
      (list) => setClasses(list),
      (err) => setLoadError(`Classes query error: ${err.message}`)
    );
    const unsubHub = subscribeToHomeHubConfig((cfg) => setHubConfig(cfg));

    return () => {
      unsubUsers();
      unsubClasses();
      unsubHub();
    };
  }, [profile]);

  const userById = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const u of users) map.set(u.uid, u);
    return map;
  }, [users]);

  const assignableTeachers = useMemo(
    () =>
      users.filter(
        (u) => u.status === 'active' && (u.role === 'teacher' || u.role === 'admin')
      ),
    [users]
  );

  const activeClassesList = useMemo(
    () => classes.filter((c) => !c.archived),
    [classes]
  );

  const studentClassesByUid = useMemo(() => {
    const map = new Map<string, ClassDoc[]>();
    for (const cls of activeClassesList) {
      for (const uid of cls.studentIds) {
        const list = map.get(uid) ?? [];
        list.push(cls);
        map.set(uid, list);
      }
    }
    return map;
  }, [activeClassesList]);

  const taughtClassesByUid = useMemo(() => {
    const map = new Map<string, ClassDoc[]>();
    for (const cls of activeClassesList) {
      const list = map.get(cls.teacherId) ?? [];
      list.push(cls);
      map.set(cls.teacherId, list);
    }
    return map;
  }, [activeClassesList]);

  const kpis = useMemo(() => {
    const pendingCount = users.filter((u) => u.status === 'pending').length;
    const activeStudents = users.filter(
      (u) => u.status === 'active' && u.role === 'student'
    ).length;
    const activeStaff = users.filter(
      (u) => u.status === 'active' && (u.role === 'teacher' || u.role === 'admin')
    ).length;
    const activeClasses = classes.filter((c) => !c.archived).length;
    return { pendingCount, activeStudents, activeStaff, activeClasses };
  }, [users, classes]);

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    return users.filter((u) => {
      if (userFilter === 'pending' && u.status !== 'pending') return false;
      if (
        (userFilter === 'student' ||
          userFilter === 'teacher' ||
          userFilter === 'admin') &&
        u.role !== userFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        u.displayName.toLowerCase().includes(q) ||
        (u.realName?.toLowerCase().includes(q) ?? false) ||
        u.email.toLowerCase().includes(q) ||
        u.rank.toLowerCase().includes(q)
      );
    });
  }, [users, userSearch, userFilter]);

  const filteredClasses = useMemo(() => {
    const q = classSearch.trim().toLowerCase();
    return classes.filter((cls) => {
      if (classFilter === 'active' && cls.archived) return false;
      if (classFilter === 'archived' && !cls.archived) return false;
      if (!q) return true;
      const teacherName = userById.get(cls.teacherId)?.displayName ?? '';
      return (
        cls.name.toLowerCase().includes(q) ||
        teacherName.toLowerCase().includes(q) ||
        (cls.joinCode?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [classes, classSearch, classFilter, userById]);

  const enrolledStudents = useMemo(() => {
    const enrolledIds = new Set<string>();
    for (const cls of classes) {
      if (!cls.archived) {
        for (const uid of cls.studentIds) enrolledIds.add(uid);
      }
    }
    return users.filter((u) => enrolledIds.has(u.uid));
  }, [classes, users]);

  const sourceClassesForTransfer = useMemo(
    () =>
      transferStudentUid
        ? classes.filter(
            (c) => !c.archived && c.studentIds.includes(transferStudentUid)
          )
        : [],
    [classes, transferStudentUid]
  );

  const destClassesForTransfer = useMemo(
    () =>
      transferFromClassId
        ? classes.filter(
            (c) =>
              !c.archived &&
              c.id !== transferFromClassId &&
              !c.studentIds.includes(transferStudentUid)
          )
        : [],
    [classes, transferFromClassId, transferStudentUid]
  );

  if (!profile) return null;

  function notify(msg: string, isErr = false) {
    setFeedback(msg);
    setFeedbackIsError(isErr);
  }

  function startEditUser(u: UserProfile) {
    setEditingUid(u.uid);
    setEditDisplayName(u.displayName);
    setEditRank(u.rank);
    setFeedback(null);
  }

  async function handleSaveUserEdit(uid: string) {
    if (!editDisplayName.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      await adminUpdateUser(uid, {
        displayName: editDisplayName,
        rank: editRank,
      });
      setEditingUid(null);
      notify(t.admin.userUpdatedMsg);
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to update user.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRoleChange(u: UserProfile, role: UserRole) {
    setBusy(true);
    setFeedback(null);
    try {
      await setUserRole(u.uid, role);
      notify(
        fmt(t.admin.roleUpdatedMsg, {
          name: u.displayName,
          role: roleLabel(role),
        })
      );
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to update role.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleStatusToggle(u: UserProfile) {
    setBusy(true);
    setFeedback(null);
    try {
      const nextStatus = u.status === 'active' ? 'pending' : 'active';
      await setStudentStatus(u.uid, nextStatus);
      notify(
        fmt(t.admin.statusUpdatedMsg, {
          name: u.displayName,
          status: statusLabel(nextStatus),
        })
      );
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to update status.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateClass(e: FormEvent) {
    e.preventDefault();
    if (!newClassName.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      await createClass({
        name: newClassName,
        teacherId: newClassTeacherId || profile!.uid,
        tier: newClassTier,
        zoomLink: newClassZoom,
        igsHomeworkNote: newClassIgsNote,
        joinCode: newClassJoinCode || undefined,
      });
      setNewClassName('');
      setNewClassZoom('');
      setNewClassIgsNote('');
      setNewClassJoinCode('');
      setShowCreateClass(false);
      notify(t.academy.dashboard.classCreated);
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to create class.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleReassignTeacher(cls: ClassDoc, teacherId: string) {
    setBusy(true);
    setFeedback(null);
    try {
      await updateClass(cls.id, { teacherId });
      const teacherName = userById.get(teacherId)?.displayName ?? teacherId;
      notify(
        fmt(t.admin.reassignedMsg, { className: cls.name, teacherName })
      );
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to reassign teacher.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleArchive(cls: ClassDoc) {
    setBusy(true);
    setFeedback(null);
    try {
      await updateClass(cls.id, { archived: !cls.archived });
      notify(
        cls.archived
          ? fmt(t.admin.restoredClassMsg, { className: cls.name })
          : fmt(t.admin.archivedClassMsg, { className: cls.name })
      );
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to update class.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteClass(cls: ClassDoc) {
    setBusy(true);
    setFeedback(null);
    try {
      await deleteClass(cls.id);
      setConfirmDeleteClassId(null);
      notify(fmt(t.admin.deletedClassMsg, { className: cls.name }));
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to delete class.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleAssignUserToClass(u: UserProfile) {
    const targetClassId = rowClassSelect[u.uid];
    if (!targetClassId) return;
    const cls = activeClassesList.find((c) => c.id === targetClassId);
    if (!cls) return;
    setBusy(true);
    setFeedback(null);
    try {
      if (u.role === 'student') {
        await addStudentToClass(cls.id, u.uid);
        notify(
          fmt(t.admin.addedStudentToClassMsg, {
            name: u.displayName,
            className: cls.name,
          })
        );
      } else {
        await updateClass(cls.id, { teacherId: u.uid });
        notify(
          fmt(t.admin.reassignedMsg, {
            className: cls.name,
            teacherName: u.displayName,
          })
        );
      }
      setRowClassSelect((prev) => ({ ...prev, [u.uid]: '' }));
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to assign class.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveStudentFromClassRow(
    u: UserProfile,
    cls: ClassDoc
  ) {
    setBusy(true);
    setFeedback(null);
    try {
      await removeStudentFromClass(cls.id, u.uid);
      notify(
        fmt(t.admin.removedStudentFromClassMsg, {
          name: u.displayName,
          className: cls.name,
        })
      );
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to remove from class.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleCrossTeacherTransfer(e: FormEvent) {
    e.preventDefault();
    if (!transferStudentUid || !transferFromClassId || !transferToClassId) return;
    setBusy(true);
    setFeedback(null);
    try {
      await transferStudentBetweenClasses({
        studentUid: transferStudentUid,
        fromClassId: transferFromClassId,
        toClassId: transferToClassId,
      });
      const studentName =
        userById.get(transferStudentUid)?.displayName ?? transferStudentUid;
      setTransferStudentUid('');
      setTransferFromClassId('');
      setTransferToClassId('');
      notify(fmt(t.admin.transferredMsg, { name: studentName }));
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to transfer student.'}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto max-w-6xl space-y-6 px-4 py-10 sm:px-6">
      <section className="flex flex-wrap items-start justify-between gap-4 rounded-2xl border border-stone-200 bg-white p-6 shadow-xs">
        <div>
          <span className="inline-block rounded-full bg-stone-900 px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wide text-amber-200">
            {t.admin.badge}
          </span>
          <h1 className="mt-2 text-2xl font-bold text-stone-900">
            {t.admin.title}
          </h1>
          <p className="mt-1 text-sm text-stone-600">{t.admin.subtitle}</p>
        </div>

        <Link
          to="/academy"
          className="rounded-lg border border-stone-300 bg-white px-3.5 py-2 text-xs font-semibold text-stone-800 hover:bg-stone-100"
        >
          {t.admin.backToAcademy}
        </Link>
      </section>

      <section className="grid gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-stone-200 bg-white p-4 shadow-xs">
          <p className="text-xs font-medium text-stone-500">
            {t.admin.kpiPending}
          </p>
          <p className="mt-1 text-2xl font-bold text-amber-700">
            {kpis.pendingCount}
          </p>
        </div>
        <div className="rounded-xl border border-stone-200 bg-white p-4 shadow-xs">
          <p className="text-xs font-medium text-stone-500">
            {t.admin.kpiStudents}
          </p>
          <p className="mt-1 text-2xl font-bold text-stone-900">
            {kpis.activeStudents}
          </p>
        </div>
        <div className="rounded-xl border border-stone-200 bg-white p-4 shadow-xs">
          <p className="text-xs font-medium text-stone-500">
            {t.admin.kpiStaff}
          </p>
          <p className="mt-1 text-2xl font-bold text-stone-900">
            {kpis.activeStaff}
          </p>
        </div>
        <div className="rounded-xl border border-stone-200 bg-white p-4 shadow-xs">
          <p className="text-xs font-medium text-stone-500">
            {t.admin.kpiClasses}
          </p>
          <p className="mt-1 text-2xl font-bold text-stone-900">
            {kpis.activeClasses}
          </p>
        </div>
      </section>

      <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-stone-200 bg-white px-5 py-3.5 shadow-xs">
        <div>
          <p className="text-xs font-bold text-stone-900">
            {locale === 'de'
              ? 'Akademie-Einstellung: Handicap-Partien'
              : locale === 'zh'
                ? '学院设置：让子对局功能'
                : 'Academy Setting: Handicap Games'}
          </p>
          <p className="text-[11px] text-stone-500">
            {locale === 'de'
              ? 'Standardmäßig ausgeschaltet. Wenn aus, spielen alle Partien ohne Vorgabesteine und die Auswahl bleibt ausgeblendet.'
              : locale === 'zh'
                ? '默认关闭。关闭时，所有对局与自动配对均为分先（不让子），且页面不显示让子选项。'
                : 'Off by default. When off, all games and auto-pairings are even (no handicap) and handicap controls stay hidden.'}
          </p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const next = !hubConfig.handicapEnabled;
              await saveHomeHubConfig({ handicapEnabled: next }, profile.uid);
              notify(
                next
                  ? locale === 'de'
                    ? 'Handicap-Funktion aktiviert.'
                    : locale === 'zh'
                      ? '已开启让子对局功能。'
                      : 'Handicap games enabled.'
                  : locale === 'de'
                    ? 'Handicap-Funktion deaktiviert (Standard).'
                    : locale === 'zh'
                      ? '已关闭让子对局功能（默认）。'
                      : 'Handicap games disabled (default).'
              );
            } catch (err: unknown) {
              notify(
                `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to save setting.'}`,
                true
              );
            } finally {
              setBusy(false);
            }
          }}
          className={`cursor-pointer rounded-full px-4 py-1.5 text-xs font-bold transition disabled:opacity-50 ${
            hubConfig.handicapEnabled
              ? 'bg-emerald-600 text-white hover:bg-emerald-700'
              : 'border border-stone-300 bg-stone-100 text-stone-700 hover:bg-stone-200'
          }`}
        >
          {hubConfig.handicapEnabled
            ? locale === 'de'
              ? '✓ Aktiviert'
              : locale === 'zh'
                ? '✓ 已开启'
                : '✓ Enabled'
            : locale === 'de'
              ? 'Aus (Standard)'
              : locale === 'zh'
                ? '已关闭（默认）'
                : 'Off (Default)'}
        </button>
      </section>

      {loadError && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-900">
          {loadError}
        </div>
      )}

      {feedback && (
        <div
          className={`rounded-xl border px-4 py-3 text-xs ${
            feedbackIsError
              ? 'border-red-200 bg-red-50 text-red-900'
              : 'border-emerald-200 bg-emerald-50 text-emerald-900'
          }`}
        >
          {feedback}
        </div>
      )}

      <div className="flex items-center gap-2 border-b border-stone-200">
        <button
          type="button"
          onClick={() => setActiveTab('users')}
          className={`cursor-pointer border-b-2 px-4 py-2.5 text-sm font-semibold transition ${
            activeTab === 'users'
              ? 'border-stone-900 text-stone-900'
              : 'border-transparent text-stone-500 hover:text-stone-900'
          }`}
        >
          {fmt(t.admin.tabUsers, { count: users.length })}
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('classes')}
          className={`cursor-pointer border-b-2 px-4 py-2.5 text-sm font-semibold transition ${
            activeTab === 'classes'
              ? 'border-stone-900 text-stone-900'
              : 'border-transparent text-stone-500 hover:text-stone-900'
          }`}
        >
          {fmt(t.admin.tabClasses, { count: classes.length })}
        </button>
      </div>

      {activeTab === 'users' && (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  ['all', t.admin.filterAll],
                  [
                    'pending',
                    fmt(t.admin.filterPending, { count: kpis.pendingCount }),
                  ],
                  ['student', t.admin.filterStudents],
                  ['teacher', t.admin.filterTeachers],
                  ['admin', t.admin.filterAdmins],
                ] as Array<[UserFilter, string]>
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setUserFilter(value)}
                  className={`cursor-pointer rounded-full px-3 py-1 text-xs font-semibold ${
                    userFilter === value
                      ? 'bg-stone-900 text-white'
                      : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <input
              type="search"
              value={userSearch}
              onChange={(e) => setUserSearch(e.target.value)}
              placeholder={t.admin.searchUsersPlaceholder}
              className="w-full rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm sm:w-64"
            />
          </div>

          <div className="overflow-x-auto rounded-2xl border border-stone-200 bg-white shadow-xs">
            <table className="min-w-full divide-y divide-stone-200 text-left text-sm">
              <thead className="bg-stone-50 text-xs font-semibold uppercase tracking-wide text-stone-500">
                <tr>
                  <th className="px-4 py-3">{t.academy.dashboard.colName}</th>
                  <th className="px-4 py-3">{t.academy.dashboard.colEmail}</th>
                  <th className="px-4 py-3">{t.academy.dashboard.colRank}</th>
                  <th className="px-4 py-3">{t.admin.colClasses}</th>
                  <th className="px-4 py-3">{t.academy.dashboard.colRole}</th>
                  <th className="px-4 py-3">{t.academy.dashboard.colStatus}</th>
                  <th className="px-4 py-3 text-right">
                    {t.academy.dashboard.colActions}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {filteredUsers.length === 0 ? (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-8 text-center text-xs text-stone-500"
                    >
                      {t.admin.noMatchingUsers}
                    </td>
                  </tr>
                ) : (
                  filteredUsers.map((u) => {
                    const isSelf = u.uid === profile.uid;
                    const isEditing = editingUid === u.uid;
                    const assignedClasses =
                      u.role === 'student'
                        ? (studentClassesByUid.get(u.uid) ?? [])
                        : (taughtClassesByUid.get(u.uid) ?? []);
                    const assignedIdSet = new Set(
                      assignedClasses.map((c) => c.id)
                    );
                    const availableClasses = activeClassesList.filter(
                      (c) => !assignedIdSet.has(c.id)
                    );

                    return (
                      <tr key={u.uid}>
                        <td className="px-4 py-3">
                          {isEditing ? (
                            <input
                              type="text"
                              value={editDisplayName}
                              onChange={(e) => setEditDisplayName(e.target.value)}
                              className="w-40 rounded border border-stone-300 px-2 py-1 text-xs"
                            />
                          ) : (
                            <div>
                              <span className="font-medium text-stone-900">
                                {u.displayName}
                                {isSelf && (
                                  <span className="ml-1.5 rounded bg-stone-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-stone-600">
                                    {t.common.you}
                                  </span>
                                )}
                              </span>
                              {u.realName && (
                                <p className="text-[11px] text-stone-500">
                                  🪪 {u.realName}
                                </p>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-xs text-stone-600">
                          {u.email}
                        </td>
                        <td className="px-4 py-3 text-xs text-stone-700">
                          {isEditing ? (
                            <input
                              type="text"
                              value={editRank}
                              onChange={(e) => setEditRank(e.target.value)}
                              className="w-20 rounded border border-stone-300 px-2 py-1 text-xs"
                            />
                          ) : (
                            u.rank
                          )}
                        </td>
                        <td className="px-4 py-3 text-xs text-stone-600">
                          <div className="flex flex-col gap-1.5">
                            {assignedClasses.length > 0 && (
                              <div className="flex flex-wrap gap-1">
                                {assignedClasses.map((cls) => (
                                  <span
                                    key={cls.id}
                                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                                      u.role === 'student'
                                        ? 'border border-stone-200 bg-stone-100 text-stone-800'
                                        : 'border border-indigo-200 bg-indigo-50 text-indigo-900'
                                    }`}
                                  >
                                    {u.role !== 'student' ? '🎓 ' : ''}
                                    {cls.name}
                                    {u.role === 'student' && (
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() =>
                                          void handleRemoveStudentFromClassRow(
                                            u,
                                            cls
                                          )
                                        }
                                        className="ml-0.5 cursor-pointer text-stone-400 hover:text-rose-600"
                                        title={t.common.remove}
                                      >
                                        ×
                                      </button>
                                    )}
                                  </span>
                                ))}
                              </div>
                            )}

                            {availableClasses.length > 0 && (
                              <div className="flex items-center gap-1">
                                <select
                                  aria-label={`Assign class for ${u.displayName}`}
                                  value={rowClassSelect[u.uid] ?? ''}
                                  disabled={busy}
                                  onChange={(e) =>
                                    setRowClassSelect((prev) => ({
                                      ...prev,
                                      [u.uid]: e.target.value,
                                    }))
                                  }
                                  className="max-w-[140px] rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[11px] text-stone-700"
                                >
                                  <option value="">
                                    {u.role === 'student'
                                      ? t.admin.assignClassPlaceholder
                                      : t.admin.assignTeacherClassPlaceholder}
                                  </option>
                                  {availableClasses.map((cls) => (
                                    <option key={cls.id} value={cls.id}>
                                      {cls.name}
                                    </option>
                                  ))}
                                </select>
                                <button
                                  type="button"
                                  disabled={busy || !rowClassSelect[u.uid]}
                                  onClick={() => void handleAssignUserToClass(u)}
                                  className="cursor-pointer rounded bg-stone-900 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-stone-800 disabled:opacity-40"
                                >
                                  {u.role === 'student'
                                    ? t.admin.addToClassBtn
                                    : t.admin.assignTeachBtn}
                                </button>
                              </div>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-xs">
                          <select
                            aria-label={`Role for ${u.displayName}`}
                            value={u.role}
                            disabled={busy || isSelf}
                            onChange={(e) =>
                              void handleRoleChange(u, e.target.value as UserRole)
                            }
                            className="rounded border border-stone-300 bg-white px-2 py-1 text-xs disabled:bg-stone-100 disabled:text-stone-500"
                          >
                            <option value="student">{roleLabel('student')}</option>
                            <option value="teacher">{roleLabel('teacher')}</option>
                            <option value="admin">{roleLabel('admin')}</option>
                          </select>
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-semibold uppercase ${
                              u.status === 'active'
                                ? 'bg-emerald-100 text-emerald-800'
                                : 'bg-amber-100 text-amber-900'
                            }`}
                          >
                            {statusLabel(u.status)}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            {isEditing ? (
                              <>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void handleSaveUserEdit(u.uid)}
                                  className="cursor-pointer rounded-md bg-stone-900 px-2.5 py-1 text-xs font-semibold text-white hover:bg-stone-800"
                                >
                                  {t.common.save}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setEditingUid(null)}
                                  className="cursor-pointer rounded-md border border-stone-300 px-2 py-1 text-xs text-stone-700 hover:bg-stone-100"
                                >
                                  {t.common.cancel}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                onClick={() => startEditUser(u)}
                                className="cursor-pointer rounded-md border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                              >
                                {t.common.edit}
                              </button>
                            )}

                            {!isSelf && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleStatusToggle(u)}
                                className={`cursor-pointer rounded-md px-2.5 py-1 text-xs font-semibold disabled:opacity-50 ${
                                  u.status === 'pending'
                                    ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                                    : 'border border-amber-300 text-amber-900 hover:bg-amber-50'
                                }`}
                              >
                                {u.status === 'pending'
                                  ? t.academy.dashboard.approveBtn
                                  : t.admin.pauseBtn}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <p className="text-xs text-stone-500">
            {t.admin.authNoteBefore} <strong>{t.admin.pauseBtn}</strong>{' '}
            {t.admin.authNoteMid} <code>status: &quot;pending&quot;</code>{' '}
            {t.admin.authNoteAfter}
          </p>
        </section>
      )}

      {activeTab === 'classes' && (
        <section className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  ['active', t.admin.classFilterActive],
                  ['archived', t.admin.classFilterArchived],
                  ['all', t.admin.classFilterAll],
                ] as Array<[ClassFilter, string]>
              ).map(([f, label]) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setClassFilter(f)}
                  className={`cursor-pointer rounded-full px-3 py-1 text-xs font-semibold ${
                    classFilter === f
                      ? 'bg-stone-900 text-white'
                      : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                type="search"
                value={classSearch}
                onChange={(e) => setClassSearch(e.target.value)}
                placeholder={t.admin.searchClassesPlaceholder}
                className="w-56 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm"
              />
              <button
                type="button"
                onClick={() => setShowCreateClass((prev) => !prev)}
                className="cursor-pointer rounded-lg bg-amber-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-amber-700"
              >
                {showCreateClass ? t.common.cancel : t.academy.dashboard.newClassBtn}
              </button>
            </div>
          </div>

          {showCreateClass && (
            <form
              onSubmit={handleCreateClass}
              className="rounded-xl border border-amber-200 bg-amber-50/40 p-5 shadow-xs"
            >
              <h2 className="text-sm font-bold text-stone-900">
                {t.admin.createClassTitle}
              </h2>
              <div className="mt-3 grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-medium text-stone-700">
                    {t.academy.dashboard.classNameLabel}
                  </label>
                  <input
                    type="text"
                    required
                    value={newClassName}
                    onChange={(e) => setNewClassName(e.target.value)}
                    placeholder={t.academy.dashboard.classNamePlaceholder}
                    className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-stone-700">
                    {t.admin.assignedTeacherLabel}
                  </label>
                  <select
                    value={newClassTeacherId}
                    onChange={(e) => setNewClassTeacherId(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
                  >
                    {assignableTeachers.map((teacher) => (
                      <option key={teacher.uid} value={teacher.uid}>
                        {teacher.displayName} ({roleLabel(teacher.role)})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-stone-700">
                    {t.classPage.tierLabel}
                  </label>
                  <select
                    value={newClassTier}
                    onChange={(e) =>
                      setNewClassTier(e.target.value as CurriculumTier)
                    }
                    className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
                  >
                    {TIER_OPTIONS.map((tier) => (
                      <option key={tier} value={tier}>
                        {tierLabel(tier)}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-stone-700">
                    {t.classPage.joinCodeLabel}
                  </label>
                  <input
                    type="text"
                    value={newClassJoinCode}
                    onChange={(e) => setNewClassJoinCode(e.target.value)}
                    placeholder={t.academy.dashboard.joinCodePlaceholder}
                    className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm uppercase"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-stone-700">
                    {t.academy.dashboard.zoomLabel}
                  </label>
                  <input
                    type="url"
                    value={newClassZoom}
                    onChange={(e) => setNewClassZoom(e.target.value)}
                    placeholder="https://zoom.us/j/..."
                    className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-stone-700">
                    {t.academy.dashboard.igsLabel}
                  </label>
                  <input
                    type="text"
                    value={newClassIgsNote}
                    onChange={(e) => setNewClassIgsNote(e.target.value)}
                    placeholder={t.academy.dashboard.igsPlaceholder}
                    className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
                  />
                </div>
              </div>

              <div className="mt-4 flex justify-end">
                <button
                  type="submit"
                  disabled={busy}
                  className="cursor-pointer rounded-lg bg-stone-900 px-4 py-2 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
                >
                  {t.academy.dashboard.createClassSubmit}
                </button>
              </div>
            </form>
          )}

          <div className="overflow-x-auto rounded-2xl border border-stone-200 bg-white shadow-xs">
            <table className="min-w-full divide-y divide-stone-200 text-left text-sm">
              <thead className="bg-stone-50 text-xs font-semibold uppercase tracking-wide text-stone-500">
                <tr>
                  <th className="px-4 py-3">{t.admin.colClass}</th>
                  <th className="px-4 py-3">{t.admin.colTier}</th>
                  <th className="px-4 py-3">{t.admin.colAssignedTeacher}</th>
                  <th className="px-4 py-3">{t.admin.colStudents}</th>
                  <th className="px-4 py-3 text-right">
                    {t.academy.dashboard.colActions}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {filteredClasses.length === 0 ? (
                  <tr>
                    <td
                      colSpan={5}
                      className="px-4 py-8 text-center text-xs text-stone-500"
                    >
                      {t.admin.noMatchingClasses}
                    </td>
                  </tr>
                ) : (
                  filteredClasses.map((cls) => (
                    <tr key={cls.id}>
                      <td className="px-4 py-3">
                        <Link
                          to={`/academy/class/${cls.id}`}
                          className="font-semibold text-stone-900 hover:text-amber-700 hover:underline"
                        >
                          {cls.name}
                        </Link>
                        <div className="mt-0.5 flex items-center gap-2 text-[11px] text-stone-500">
                          {cls.joinCode && (
                            <span className="font-mono">{cls.joinCode}</span>
                          )}
                          {cls.archived && (
                            <span className="rounded bg-stone-200 px-1.5 py-0.5 font-semibold uppercase text-stone-600">
                              {t.classPage.archivedBadge}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs text-stone-600">
                        {tierLabel(cls.tier)}
                      </td>
                      <td className="px-4 py-3 text-xs">
                        <select
                          aria-label={`Teacher for ${cls.name}`}
                          value={cls.teacherId}
                          disabled={busy}
                          onChange={(e) =>
                            void handleReassignTeacher(cls, e.target.value)
                          }
                          className="rounded border border-stone-300 bg-white px-2 py-1 text-xs"
                        >
                          {!assignableTeachers.some(
                            (teacher) => teacher.uid === cls.teacherId
                          ) && (
                            <option value={cls.teacherId}>
                              {userById.get(cls.teacherId)?.displayName ??
                                cls.teacherId}
                            </option>
                          )}
                          {assignableTeachers.map((teacher) => (
                            <option key={teacher.uid} value={teacher.uid}>
                              {teacher.displayName} ({roleLabel(teacher.role)})
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="px-4 py-3 text-xs text-stone-700">
                        {cls.studentIds.length}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <Link
                            to={`/academy/class/${cls.id}`}
                            className="rounded-md border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                          >
                            {t.common.open}
                          </Link>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleToggleArchive(cls)}
                            className="cursor-pointer rounded-md border border-stone-300 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-100"
                          >
                            {cls.archived ? t.common.restore : t.common.archive}
                          </button>

                          {confirmDeleteClassId === cls.id ? (
                            <>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleDeleteClass(cls)}
                                className="cursor-pointer rounded-md bg-red-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-red-700"
                              >
                                {t.common.confirm}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteClassId(null)}
                                className="cursor-pointer rounded-md border border-stone-300 px-2 py-1 text-xs text-stone-600"
                              >
                                {t.common.cancel}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => setConfirmDeleteClassId(cls.id)}
                              className="cursor-pointer rounded-md border border-red-200 px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-50"
                            >
                              {t.common.delete}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <form
            onSubmit={handleCrossTeacherTransfer}
            className="rounded-2xl border border-stone-200 bg-white p-6 shadow-xs"
          >
            <h2 className="text-sm font-bold text-stone-900">
              {t.admin.transferHeading}
            </h2>
            <p className="mt-1 text-xs text-stone-500">
              {t.admin.transferDescBefore} <code>writeBatch</code>{' '}
              {t.admin.transferDescMid} <code>studentIds[]</code>.
            </p>

            <div className="mt-4 grid gap-3 sm:grid-cols-4">
              <select
                aria-label="Select student to transfer"
                value={transferStudentUid}
                onChange={(e) => {
                  setTransferStudentUid(e.target.value);
                  setTransferFromClassId('');
                  setTransferToClassId('');
                }}
                className="rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs"
              >
                <option value="">{t.admin.selectStudentStep}</option>
                {enrolledStudents.map((s) => (
                  <option key={s.uid} value={s.uid}>
                    {s.displayName} ({s.rank})
                  </option>
                ))}
              </select>

              <select
                aria-label="Source class"
                value={transferFromClassId}
                disabled={!transferStudentUid}
                onChange={(e) => {
                  setTransferFromClassId(e.target.value);
                  setTransferToClassId('');
                }}
                className="rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs disabled:bg-stone-100"
              >
                <option value="">{t.admin.fromClassStep}</option>
                {sourceClassesForTransfer.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>

              <select
                aria-label="Destination class"
                value={transferToClassId}
                disabled={!transferFromClassId}
                onChange={(e) => setTransferToClassId(e.target.value)}
                className="rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs disabled:bg-stone-100"
              >
                <option value="">{t.admin.toClassStep}</option>
                {destClassesForTransfer.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>

              <button
                type="submit"
                disabled={
                  busy ||
                  !transferStudentUid ||
                  !transferFromClassId ||
                  !transferToClassId
                }
                className="cursor-pointer rounded-lg bg-stone-900 px-4 py-2 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-40"
              >
                {t.admin.transferSubmit}
              </button>
            </div>
          </form>
        </section>
      )}
    </main>
  );
}

export default AdminPage;
