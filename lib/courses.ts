import { cacheLife, cacheTag } from 'next/cache'
import { and, asc, desc, eq, inArray, ne, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@/lib/db'
import { courses, enrollments, lessons, users } from '@/lib/db/schema'
import { hasPaidAccess } from '@/lib/payment-status'
import { sanitizeArticleContent } from '@/lib/article-content.server'
import { formatTotalDuration, resolveLessonDuration } from '@/lib/reading-time'
import { resolveCourseImage } from '@/lib/course-image'
import { hideComingSoonContent } from '@/lib/lesson-visibility'
import {
  getCourseInstructorProfiles,
  getPublishedCourseCounts,
  type CourseInstructorProfile,
} from '@/lib/course-instructors.server'

export type CourseInstructor = {
  id: string
  name: string
  slug: string
  title: string
  bio: string
  image: string
  rating: number
  reviewsCount: number
  studentsCount: number
  coursesCount: number
}

// Frontend Course type
export type Course = {
  id: string
  slug: string
  title: string
  description: string
  shortDescription: string
  image: string
  coverImage: string
  previewVideo: string
  instructor: CourseInstructor
  instructors: CourseInstructor[]
  price: number
  originalPrice: number | null
  isFree: boolean
  lessonsCount: number
  articlesCount: number
  sectionsCount: number
  duration: string
  rating: number
  reviewsCount: number
  studentsCount: number
  level: 'Iniciante' | 'Intermediário' | 'Avançado'
  category: string
  status: 'Ativo' | 'Rascunho' | 'Inativo'
  isBestSeller: boolean
  tags: string[]
  language: string
  lastUpdated: string
  publishedAt: string | null
}

export type CoursesPagination = {
  currentPage: number
  totalPages: number
  totalCourses: number
  coursesPerPage: number
  hasNextPage: boolean
  hasPrevPage: boolean
}

// Format duration from minutes to readable string
function formatDuration(minutes: number | null): string {
  if (!minutes) return '0h'
  const hours = Math.floor(minutes / 60)
  const mins = minutes % 60
  if (hours === 0) return `${mins}min`
  if (mins === 0) return `${hours}h`
  return `${hours}h ${mins}min`
}

type CourseLessonStats = { lessonsCount: number; articlesCount: number; totalSeconds: number }

// Totals count every lesson in the course, including hidden and coming-soon ones,
// so the catalog reflects the full program even before every lesson is released.
async function getCourseLessonStats(courseIds: string[]): Promise<Map<string, CourseLessonStats>> {
  const stats = new Map<string, CourseLessonStats>()
  if (courseIds.length === 0) return stats

  const rows = await db
    .select({
      courseId: lessons.courseId,
      type: lessons.type,
      duration: lessons.duration,
      content: sql<string | null>`case when ${lessons.type} = 'article' then ${lessons.content} end`,
    })
    .from(lessons)
    .where(inArray(lessons.courseId, courseIds))

  for (const row of rows) {
    const current = stats.get(row.courseId) ?? { lessonsCount: 0, articlesCount: 0, totalSeconds: 0 }
    current.lessonsCount += 1
    if (row.type === 'article') current.articlesCount += 1
    current.totalSeconds += resolveLessonDuration(row)
    stats.set(row.courseId, current)
  }
  return stats
}

function withLessonStats<T extends { id: string }>(course: T, stats: Map<string, CourseLessonStats>) {
  return { ...course, ...(stats.get(course.id) ?? { lessonsCount: 0, articlesCount: 0, totalSeconds: 0 }) }
}

// Format date in Portuguese
function formatDate(date: Date): string {
  return new Intl.DateTimeFormat('pt-BR', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date)
}

// Transform DB course row to frontend Course type
function transformCourse(course: { id: string; slug: string; title: string; description: string; shortDescription: string | null; level: string; category: string; language: string; duration: number | null; thumbnail: string | null; coverImage: string | null; previewVideo: string | null; price: string | null; discountPrice: string | null; isFree: boolean; isPublished: boolean; publishedAt: Date | null; enrollmentCount: number; averageRating: string | null; reviewCount: number; createdAt: Date; updatedAt: Date; instructorId: string; instructorName: string | null; instructorDisplayName: string | null; instructorAvatar: string | null; instructorBio: string | null; lessonsCount: number; articlesCount?: number; totalSeconds?: number }, assignedProfiles: CourseInstructorProfile[] = [], courseCounts: Map<string, number> = new Map()): Course {
  const price = course.price ? parseFloat(course.price.toString()) : 0
  const discountPrice = course.discountPrice ? parseFloat(course.discountPrice.toString()) : null
  const rating = course.averageRating ? parseFloat(course.averageRating.toString()) : 0
  
  let status: 'Ativo' | 'Rascunho' | 'Inativo' = 'Rascunho'
  if (course.isPublished) status = 'Ativo'
  
  const isBestSeller = course.enrollmentCount > 1000
  const primaryInstructor: CourseInstructor = {
    id: course.instructorId,
    name: course.instructorDisplayName || course.instructorName || 'Unknown',
    slug: course.instructorId,
    title: '',
    bio: course.instructorBio || '',
    image: course.instructorAvatar || '/images/default-avatar.svg',
    rating: 0,
    reviewsCount: 0,
    studentsCount: 0,
    coursesCount: courseCounts.get(course.instructorId) ?? 0,
  }
  const instructors = assignedProfiles.length > 0
    ? assignedProfiles.map((profile) => ({
        id: profile.id,
        name: profile.displayName || profile.name || 'Unknown',
        slug: profile.id,
        title: '',
        bio: profile.bio || '',
        image: profile.image || '/images/default-avatar.svg',
        rating: 0,
        reviewsCount: 0,
        studentsCount: 0,
        coursesCount: courseCounts.get(profile.id) ?? 0,
      }))
    : [primaryInstructor]
  
  return {
    id: course.id,
    slug: course.slug,
    title: course.title,
    description: course.description,
    shortDescription: course.shortDescription || '',
    image: resolveCourseImage(course.thumbnail, course.coverImage),
    coverImage: course.coverImage || '',
    previewVideo: course.previewVideo || '',
    instructor: instructors[0] || primaryInstructor,
    instructors,
    price: discountPrice !== null ? discountPrice : price,
    originalPrice: discountPrice !== null ? price : null,
    isFree: course.isFree,
    lessonsCount: course.lessonsCount,
    articlesCount: course.articlesCount ?? 0,
    sectionsCount: 0,
    duration: course.totalSeconds ? formatTotalDuration(course.totalSeconds) : formatDuration(course.duration),
    rating,
    reviewsCount: course.reviewCount,
    studentsCount: course.enrollmentCount,
    level: course.level as 'Iniciante' | 'Intermediário' | 'Avançado',
    category: course.category,
    status,
    isBestSeller,
    tags: [],
    language: course.language,
    lastUpdated: formatDate(course.updatedAt),
    publishedAt: course.publishedAt ? course.publishedAt.toISOString() : null,
  }
}

async function fetchCourses(page: number, limit: number, category?: string) {
  const instructor = alias(users, 'instructor')
  const where = and(
    eq(courses.isPublished, true),
    category && category !== 'Todos' ? eq(courses.category, category) : undefined,
  )

  const courseCols = {
    id: courses.id, slug: courses.slug, title: courses.title, description: courses.description,
    shortDescription: courses.shortDescription, level: courses.level, category: courses.category,
    language: courses.language, duration: courses.duration, thumbnail: courses.thumbnail,
    coverImage: courses.coverImage, previewVideo: courses.previewVideo, price: courses.price,
    discountPrice: courses.discountPrice, isFree: courses.isFree, isPublished: courses.isPublished,
    publishedAt: courses.publishedAt, enrollmentCount: courses.enrollmentCount,
    averageRating: courses.averageRating, reviewCount: courses.reviewCount,
    createdAt: courses.createdAt, updatedAt: courses.updatedAt,
    instructorId: instructor.id, instructorName: instructor.name,
    instructorDisplayName: instructor.displayName, instructorAvatar: instructor.image,
    instructorBio: instructor.bio,
  }

  const [rows, [{ total }], categoriesRaw] = await Promise.all([
    db.select(courseCols).from(courses).innerJoin(instructor, eq(courses.instructorId, instructor.id)).where(where).orderBy(desc(courses.enrollmentCount), desc(courses.averageRating), desc(courses.id)).offset((page - 1) * limit).limit(limit),
    db.select({ total: sql<number>`count(*)::int` }).from(courses).where(where),
    db.selectDistinct({ category: courses.category }).from(courses).where(eq(courses.isPublished, true)).orderBy(asc(courses.category)),
  ])

  // Batch lesson counts for all courses on this page in one query (avoids correlated subquery per row)
  const courseIds = rows.map((r) => r.id)
  const [lessonStats, instructorProfiles] = await Promise.all([
    getCourseLessonStats(courseIds),
    getCourseInstructorProfiles(courseIds),
  ])
  const instructorsByCourse = new Map<string, CourseInstructorProfile[]>()
  for (const profile of instructorProfiles) {
    const profiles = instructorsByCourse.get(profile.courseId) || []
    profiles.push(profile)
    instructorsByCourse.set(profile.courseId, profiles)
  }
  const instructorCourseCounts = await getPublishedCourseCounts([
    ...rows.map((r) => r.instructorId),
    ...instructorProfiles.map((p) => p.id),
  ])

  const transformedCourses = rows.map((r) => transformCourse(
    withLessonStats(r, lessonStats),
    instructorsByCourse.get(r.id),
    instructorCourseCounts,
  ))
  const totalCourses = Number(total)
  const totalPages = Math.ceil(totalCourses / limit)
  const categories = ['Todos', ...categoriesRaw.map((c) => c.category)]

  return {
    courses: transformedCourses,
    pagination: { currentPage: page, totalPages, totalCourses, coursesPerPage: limit, hasNextPage: page < totalPages, hasPrevPage: page > 1 },
    categories,
  }
}

// Get paginated courses with optional category filter using Next.js 16 Cache Components
export async function getCourses(page: number, limit: number, category?: string) {
  'use cache'
  cacheLife('hours') // Courses change less frequently
  cacheTag('courses', `courses-list-${page}-${limit}-${category || 'all'}`)
  
  return fetchCourses(page, limit, category)
}

async function fetchCourseBySlug(slug: string) {
  const instructor = alias(users, 'instructor')
  const courseCols = {
    id: courses.id, slug: courses.slug, title: courses.title, description: courses.description,
    shortDescription: courses.shortDescription, level: courses.level, category: courses.category,
    language: courses.language, duration: courses.duration, thumbnail: courses.thumbnail,
    coverImage: courses.coverImage, previewVideo: courses.previewVideo, price: courses.price,
    discountPrice: courses.discountPrice, isFree: courses.isFree, isPublished: courses.isPublished,
    publishedAt: courses.publishedAt, enrollmentCount: courses.enrollmentCount,
    averageRating: courses.averageRating, reviewCount: courses.reviewCount,
    createdAt: courses.createdAt, updatedAt: courses.updatedAt,
    instructorId: instructor.id, instructorName: instructor.name,
    instructorDisplayName: instructor.displayName, instructorAvatar: instructor.image,
    instructorBio: instructor.bio,
  }

  const course = await db.select(courseCols).from(courses).innerJoin(instructor, eq(courses.instructorId, instructor.id)).where(and(eq(courses.slug, slug), eq(courses.isPublished, true))).limit(1).then((r) => r[0] ?? null)
  if (!course) return null

  const [courseLessons, related] = await Promise.all([
    db.select({ id: lessons.id, title: lessons.title, description: lessons.description, duration: lessons.duration, order: lessons.order, sectionTitle: lessons.sectionTitle, isFree: lessons.isFree, isComingSoon: lessons.isComingSoon, type: lessons.type, content: lessons.content, videoUrl: lessons.videoUrl, videoProvider: lessons.videoProvider }).from(lessons).where(and(eq(lessons.courseId, course.id), or(eq(lessons.isPublished, true), eq(lessons.isComingSoon, true)))).orderBy(asc(lessons.order)),
    db.select(courseCols).from(courses).innerJoin(instructor, eq(courses.instructorId, instructor.id)).where(and(eq(courses.category, course.category), ne(courses.slug, slug), eq(courses.isPublished, true))).orderBy(desc(courses.enrollmentCount)).limit(3),
  ])

  // Only expose video URLs for free/preview lessons — paid lesson videos must
  // never leak into the public payload (or into structured data).
  // Azure-hosted videos remain private even for free previews.
  const safeLessons = courseLessons.map(hideComingSoonContent).map(({ content, ...l }) => {
    const isAzure = l.videoProvider === 'azure'
    return {
      ...l,
      duration: resolveLessonDuration({ type: l.type, duration: l.duration, content }),
      videoUrl: l.isFree && !isAzure ? l.videoUrl : null,
      videoProvider: l.isFree && !isAzure ? l.videoProvider : null,
    }
  })

  // Lesson totals include hidden lessons; the public lesson list above does not.
  const relatedIds = related.map((r) => r.id)
  const lessonStats = await getCourseLessonStats([course.id, ...relatedIds])
  const allCourseIds = [course.id, ...relatedIds]
  const instructorProfiles = await getCourseInstructorProfiles(allCourseIds)
  const instructorsByCourse = new Map<string, CourseInstructorProfile[]>()
  for (const profile of instructorProfiles) {
    const profiles = instructorsByCourse.get(profile.courseId) || []
    profiles.push(profile)
    instructorsByCourse.set(profile.courseId, profiles)
  }
  const instructorCourseCounts = await getPublishedCourseCounts([
    course.instructorId,
    ...related.map((r) => r.instructorId),
    ...instructorProfiles.map((p) => p.id),
  ])

  return {
    course: transformCourse(
      withLessonStats(course, lessonStats),
      instructorsByCourse.get(course.id),
      instructorCourseCounts,
    ),
    lessons: safeLessons,
    relatedCourses: related.map((r) => transformCourse(
      withLessonStats(r, lessonStats),
      instructorsByCourse.get(r.id),
      instructorCourseCounts,
    )),
  }
}

// Get single course by slug with related courses using Next.js 16 Cache Components
export async function getCourseBySlug(slug: string) {
  'use cache'
  cacheLife('hours')
  cacheTag('courses', `course-${slug}`)
  
  return fetchCourseBySlug(slug)
}

// Keep lesson media out of the cached public payload and only return it to
// users who can access the classroom.
export async function getEnrolledCourseBySlug(slug: string, userId: string) {
  const courseData = await getCourseBySlug(slug)
  if (!courseData) return null

  const enrollment = await db
    .select({ id: enrollments.id, paymentStatus: enrollments.paymentStatus })
    .from(enrollments)
    .where(and(
      eq(enrollments.userId, userId),
      eq(enrollments.courseId, courseData.course.id),
    ))
    .limit(1)
    .then((rows) => rows[0] ?? null)

  if (!enrollment || !hasPaidAccess(enrollment.paymentStatus)) return null

  const enrolledLessons = await db
    .select({
      id: lessons.id,
      title: lessons.title,
      description: lessons.description,
      duration: lessons.duration,
      order: lessons.order,
      sectionTitle: lessons.sectionTitle,
      isFree: lessons.isFree,
      isComingSoon: lessons.isComingSoon,
      type: lessons.type,
      content: lessons.content,
      references: lessons.references,
      videoUrl: lessons.videoUrl,
      videoProvider: lessons.videoProvider,
    })
    .from(lessons)
    .where(and(
      eq(lessons.courseId, courseData.course.id),
      or(eq(lessons.isPublished, true), eq(lessons.isComingSoon, true)),
    ))
    .orderBy(asc(lessons.order))

  return {
    ...courseData,
    lessons: enrolledLessons.map((row) => {
      const lesson = hideComingSoonContent(row)
      return {
        ...lesson,
        duration: resolveLessonDuration(lesson),
        content: sanitizeArticleContent(lesson.content),
        references: sanitizeArticleContent(lesson.references),
      }
    }),
  }
}

async function fetchCourseMetadata(slug: string) {
  const instructor = alias(users, 'instructor')
  const row = await db
    .select({ title: courses.title, description: courses.description, shortDescription: courses.shortDescription, thumbnail: courses.thumbnail, coverImage: courses.coverImage, category: courses.category, level: courses.level, publishedAt: courses.publishedAt, instructorName: instructor.name, instructorDisplayName: instructor.displayName })
    .from(courses)
    .innerJoin(instructor, eq(courses.instructorId, instructor.id))
    .where(and(eq(courses.slug, slug), eq(courses.isPublished, true)))
    .limit(1)
    .then((r) => r[0] ?? null)

  if (!row) return null

  return {
    title: row.title,
    description: row.shortDescription || row.description,
    image: resolveCourseImage(row.thumbnail, row.coverImage),
    category: row.category,
    level: row.level || 'Iniciante',
    date: row.publishedAt?.toISOString(),
    instructorName: row.instructorDisplayName || row.instructorName || 'lutteros',
  }
}

// Get course metadata only (for generateMetadata) using Next.js 16 Cache Components
export async function getCourseMetadata(slug: string) {
  'use cache'
  cacheLife('hours')
  cacheTag('courses', `course-${slug}`)
  
  return fetchCourseMetadata(slug)
}

// Get all course slugs for generateStaticParams
export async function getAllCourseSlugs(): Promise<string[]> {
  'use cache'
  cacheLife('hours')
  cacheTag('courses', 'course-slugs')
  
  const rows = await db.select({ slug: courses.slug }).from(courses).where(eq(courses.isPublished, true))
  const slugs = rows.map((c) => c.slug)
  if (slugs.length === 0) return ['_placeholder']
  return slugs
}

// Get initial courses for SSR (first page)
export async function getInitialCourses() {
  'use cache'
  cacheLife('hours') // course admin handlers call revalidateTag('courses') on save; TTL is just a fallback
  cacheTag('courses', 'courses-initial')
  
  return fetchCourses(1, 12) // First page with 12 courses
}

// Get course stats for dashboard
async function fetchCourseStats() {
  const [rows] = await db.select({
    total: sql<number>`count(*)::int`,
    published: sql<number>`count(*) filter (where ${courses.isPublished} = true)::int`,
    totalEnrollments: sql<number>`coalesce(sum(${courses.enrollmentCount}), 0)::int`,
    avgRating: sql<number>`avg(case when ${courses.isPublished} then ${courses.averageRating}::float else null end)`,
  }).from(courses)

  const totalCourses = Number(rows.total)
  const publishedCourses = Number(rows.published)

  return {
    totalCourses,
    publishedCourses,
    draftCourses: totalCourses - publishedCourses,
    totalEnrollments: Number(rows.totalEnrollments),
    averageRating: rows.avgRating ? parseFloat(String(rows.avgRating)) : 0,
  }
}

// Get course stats with caching
export async function getCourseStats() {
  'use cache'
  cacheLife('hours') // course admin handlers call revalidateTag('courses') on save; TTL is just a fallback
  cacheTag('courses', 'courses-stats')
  
  return fetchCourseStats()
}
